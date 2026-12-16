package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/coder/websocket"
	"log"
	"math/rand/v2"
	"mcplatform/connector/internal/config"
	"mcplatform/connector/internal/mcpclient"
	"net/http"
	"os"
	"runtime"
	"sync"
	"time"
)

type Handler interface {
	Execute(context.Context, string, json.RawMessage) (any, error)
	Status() []map[string]string
}
type Runner struct {
	Config  config.Config
	Handler Handler
	Client  *http.Client
	Logger  *log.Logger
	Changed func(ConnectionState)
}

type ConnectionState struct {
	Phase string
	Error string
}

func (r *Runner) report(phase string, err error) {
	if r.Changed == nil {
		return
	}
	state := ConnectionState{Phase: phase}
	if err != nil {
		state.Error = err.Error()
	}
	r.Changed(state)
}

const (
	wsWriteTimeout = 15 * time.Second
	wsPingTimeout  = 10 * time.Second
	// Fits a 50 MiB MCPB archive base64-encoded (~66.7 MiB) plus JSON envelope.
	wsReadLimit           = 72 << 20
	maxReconnectDelay     = 30 * time.Second
	maxConcurrentRequests = 64
)

func (r *Runner) Run(ctx context.Context) error {
	delay := ReconnectDelay
	for {
		if ctx.Err() != nil {
			return nil
		}
		connectedAt := time.Time{}
		err := r.session(ctx, func() { connectedAt = time.Now() })
		if handler, ok := r.Handler.(interface{ Disconnected() error }); ok {
			err = errors.Join(err, handler.Disconnected())
		}
		if ctx.Err() != nil {
			return nil
		}
		if !connectedAt.IsZero() && time.Since(connectedAt) >= 30*time.Second {
			delay = ReconnectDelay
		}
		wait := delay
		var originMismatch *OriginMismatchError
		if errors.As(err, &originMismatch) && wait < maxReconnectDelay {
			wait = maxReconnectDelay
		}
		jitter := time.Duration(rand.Int64N(int64(wait/4) + 1))
		sleep := wait + jitter
		r.report("reconnecting", err)
		r.Logger.Printf("device channel disconnected: %v; reconnecting in %s; requests are not replayed", err, sleep)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(sleep):
		}
		if delay < maxReconnectDelay {
			delay *= 2
			if delay > maxReconnectDelay {
				delay = maxReconnectDelay
			}
		}
	}
}
func (r *Runner) session(parent context.Context, onConnected func()) error {
	r.report("connecting", nil)
	u, err := config.ValidateServer(r.Config.Server)
	if err != nil {
		return err
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = "/api/v1/devices/channel"
	conn, resp, err := websocket.Dial(parent, u.String(), &websocket.DialOptions{HTTPClient: r.Client})
	if err != nil {
		if resp != nil {
			return fmt.Errorf("channel HTTP %d", resp.StatusCode)
		}
		return err
	}
	defer conn.CloseNow()
	if err = r.authenticate(parent, conn); err != nil {
		return err
	}
	conn.SetReadLimit(wsReadLimit)
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	hostname, err := os.Hostname()
	if err != nil {
		return err
	}
	capabilities := []string{"sessions", "health", "oauth", "elicitation", "apps"}
	if handler, ok := r.Handler.(interface{ Capabilities() []string }); ok {
		capabilities = handler.Capabilities()
	}
	if err = r.send(ctx, conn, map[string]any{"v": 1, "type": "hello", "os": runtime.GOOS, "version": Version, "hostname": hostname, "capabilities": capabilities}); err != nil {
		return err
	}
	if onConnected != nil {
		onConnected()
	}
	r.report("connected", nil)
	if handler, ok := r.Handler.(interface{ SetLocalNotifier(func()) }); ok {
		handler.SetLocalNotifier(func() {
			if err := r.send(ctx, conn, map[string]any{"v": 1, "type": "local.changed"}); err != nil {
				r.Logger.Printf("Local change notification: %v", err)
				conn.CloseNow()
			}
		})
		defer handler.SetLocalNotifier(nil)
	}
	if handler, ok := r.Handler.(interface {
		SetNotifier(func(mcpclient.Notification))
	}); ok {
		handler.SetNotifier(func(event mcpclient.Notification) {
			if err := r.send(ctx, conn, event); err != nil {
				r.Logger.Printf("MCP notification delivery failed: %v", err)
				conn.CloseNow()
			}
		})
		defer handler.SetNotifier(nil)
	}
	go r.heartbeat(ctx, conn)
	return r.read(ctx, conn)
}
func (r *Runner) send(ctx context.Context, conn *websocket.Conn, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	return conn.Write(writeCtx, websocket.MessageText, data)
}
func (r *Runner) heartbeat(ctx context.Context, conn *websocket.Conn) {
	ticker := time.NewTicker(HeartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, wsPingTimeout)
			pingErr := conn.Ping(pingCtx)
			cancel()
			if pingErr != nil {
				r.Logger.Printf("heartbeat ping: %v", pingErr)
				conn.CloseNow()
				return
			}
			if err := r.send(ctx, conn, map[string]any{"v": 1, "type": "heartbeat", "services": r.Handler.Status()}); err != nil {
				r.Logger.Printf("heartbeat: %v", err)
				conn.CloseNow()
				return
			}
		}
	}
}
func (r *Runner) read(ctx context.Context, conn *websocket.Conn) error {
	var mu sync.Mutex
	active := map[string]context.CancelFunc{}
	slots := make(chan struct{}, maxConcurrentRequests)
	var workers sync.WaitGroup
	defer func() {
		mu.Lock()
		for _, cancel := range active {
			cancel()
		}
		mu.Unlock()
		workers.Wait()
	}()
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		msg, err := Decode(raw)
		if err != nil {
			return err
		}
		mu.Lock()
		if msg.Type == "cancel" {
			if cancel := active[msg.ID]; cancel != nil {
				cancel()
			}
			mu.Unlock()
			continue
		}
		if _, exists := active[msg.ID]; exists {
			mu.Unlock()
			return fmt.Errorf("duplicate request ID")
		}
		callCtx, cancel := context.WithDeadline(ctx, msg.Deadline)
		active[msg.ID] = cancel
		mu.Unlock()
		workers.Add(1)
		go func() {
			defer workers.Done()
			defer cancel()
			defer func() { mu.Lock(); delete(active, msg.ID); mu.Unlock() }()
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-callCtx.Done():
				response := Result{V: 1, Type: "result", ID: msg.ID, Error: executionError(callCtx, callCtx.Err())}
				_ = r.send(ctx, conn, response)
				return
			}
			result, err := r.Handler.Execute(callCtx, msg.Method, msg.Params)
			response := Result{V: 1, Type: "result", ID: msg.ID, Result: result}
			if err != nil {
				response.Result = nil
				response.Error = executionError(callCtx, err)
			}
			if err = r.send(ctx, conn, response); err != nil {
				r.Logger.Printf("result delivery failed for %s; outcome unknown at platform: %v", msg.ID, err)
			}
		}()
	}
}
