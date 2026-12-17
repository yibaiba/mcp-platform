package mcpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

var blockedMetadataHosts = map[string]bool{
	"metadata.google.internal":  true,
	"metadata.goog":             true,
	"metadata":                  true,
	"instance-data":             true,
	"instance-data.ec2.internal": true,
}

func isMetadataIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if addr.Is4() {
		b := addr.As4()
		return b[0] == 169 && b[1] == 254
	}
	return addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast()
}

func isPrivateOrLoopbackIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if addr.Is4() {
		b := addr.As4()
		// CGNAT 100.64.0.0/10
		if b[0] == 100 && (b[1]&0xc0) == 64 {
			return true
		}
	}
	return addr.IsLoopback() || addr.IsPrivate() || addr.IsUnspecified() || addr.IsMulticast() || isMetadataIP(addr)
}

func oauthSafeTransport(base http.RoundTripper, allowPrivateHost string) http.RoundTripper {
	var tr *http.Transport
	if existing, ok := base.(*http.Transport); ok && existing != nil {
		tr = existing.Clone()
	} else {
		tr = http.DefaultTransport.(*http.Transport).Clone()
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid OAuth dial address")
		}
		cleanHost := strings.TrimSuffix(strings.ToLower(strings.Trim(host, "[]")), ".")
		if cleanHost == "" || blockedMetadataHosts[cleanHost] {
			return nil, fmt.Errorf("OAuth request blocked: cloud metadata host denied")
		}
		allowPrivate := allowPrivateHost != "" && strings.EqualFold(addr, allowPrivateHost)
		ips, err := net.DefaultResolver.LookupIPAddr(ctx, cleanHost)
		if err != nil || len(ips) == 0 {
			return nil, fmt.Errorf("OAuth host DNS resolution failed")
		}
		var chosen string
		for _, ipAddr := range ips {
			parsed, ok := netip.AddrFromSlice(ipAddr.IP)
			if !ok {
				return nil, fmt.Errorf("OAuth request blocked: invalid resolved IP")
			}
			if isMetadataIP(parsed) {
				return nil, fmt.Errorf("OAuth request blocked: link-local/metadata IP denied")
			}
			if !allowPrivate && isPrivateOrLoopbackIP(parsed) {
				return nil, fmt.Errorf("OAuth request blocked: loopback/private IP denied (%s)", parsed.String())
			}
			if chosen == "" {
				chosen = parsed.Unmap().String()
			}
		}
		return dialer.DialContext(ctx, network, net.JoinHostPort(chosen, port))
	}
	return tr
}

func normalizedHostPort(u *url.URL) string {
	if u == nil || u.Host == "" {
		return ""
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(strings.ToLower(strings.TrimSuffix(host, ".")), port)
}

// OAuthRequest is private device coordination, not a registered MCP tool.
func (m *Manager) OAuthRequest(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ConnectionID string            `json:"connectionId"`
		BindingID    string            `json:"bindingId"`
		Config       Config            `json:"config"`
		URL          string            `json:"url"`
		Method       string            `json:"method"`
		Headers      map[string]string `json:"headers"`
		Body         string            `json:"body"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if p.ConnectionID == "" || p.BindingID == "" || p.Config.Transport == "stdio" {
		return nil, fmt.Errorf("OAuth request requires HTTP connection and binding")
	}
	if p.Method != "GET" && p.Method != "POST" {
		return nil, fmt.Errorf("OAuth channel accepts GET/POST only")
	}
	target, err := url.Parse(p.URL)
	if err != nil || target.Host == "" || target.User != nil || (target.Scheme != "http" && target.Scheme != "https") {
		return nil, fmt.Errorf("invalid OAuth URL")
	}
	cleanTargetHost := strings.TrimSuffix(strings.ToLower(target.Hostname()), ".")
	if blockedMetadataHosts[cleanTargetHost] {
		return nil, fmt.Errorf("OAuth request blocked: cloud metadata host denied")
	}
	var allowedPrivateHostPort string
	if strings.TrimSpace(p.Config.URL) != "" {
		if cfgURL, parseErr := url.Parse(p.Config.URL); parseErr == nil && cfgURL.Host != "" {
			allowedPrivateHostPort = normalizedHostPort(cfgURL)
		}
	}
	request, err := http.NewRequestWithContext(ctx, p.Method, p.URL, strings.NewReader(p.Body))
	if err != nil {
		return nil, err
	}
	for name, value := range p.Headers {
		switch strings.ToLower(name) {
		case "accept", "content-type", "authorization", "mcp-protocol-version":
			request.Header.Set(name, value)
		default:
			return nil, fmt.Errorf("header is not part of the OAuth coordination channel: %s", name)
		}
	}
	client := &http.Client{
		Transport:     oauthSafeTransport(m.transport, allowedPrivateHostPort),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	const maxOAuthBodyBytes = 4 << 20
	body, err := io.ReadAll(io.LimitReader(response.Body, maxOAuthBodyBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxOAuthBodyBytes {
		return nil, fmt.Errorf("OAuth response body exceeds size limit")
	}
	headers := map[string]string{}
	for _, name := range []string{"Content-Type", "WWW-Authenticate", "Location"} {
		if value := response.Header.Get(name); value != "" {
			headers[name] = value
		}
	}
	return map[string]any{"status": response.StatusCode, "headers": headers, "body": string(body)}, nil
}
