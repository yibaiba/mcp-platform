package local

import (
	"context"
	"encoding/json"
	"fmt"
	"mcplatform/connector/internal/local/model"
)

type updateInput struct {
	Force   bool   `json:"force,omitempty"`
	Version string `json:"version,omitempty"`
}

func (s *Service) updateRequest(ctx context.Context, r model.Request, remote bool) (any, error) {
	if remote {
		return nil, fmt.Errorf("connector self-update can only be accessed on this device")
	}
	if s.options.Updater == nil {
		return nil, fmt.Errorf("connector self-update service unavailable")
	}
	var input updateInput
	if len(r.Content) > 0 && string(r.Content) != "null" {
		if err := json.Unmarshal(r.Content, &input); err != nil {
			return nil, fmt.Errorf("invalid update request payload")
		}
	}
	switch r.Action {
	case "update.status":
		return s.options.Updater.Status(), nil
	case "update.check":
		return s.options.Updater.Check(ctx, input.Force)
	case "update.apply":
		return s.options.Updater.Apply(ctx, input.Version)
	case "update.rollback":
		return s.options.Updater.Rollback(ctx, input.Version)
	case "update.restart":
		if err := s.options.Updater.Restart(); err != nil {
			return nil, err
		}
		return map[string]any{
			"restarting": true,
			"message":    "连接器正在优雅退出，若已注册系统服务将自动拉起，否则请手动重新启动。",
		}, nil
	default:
		return nil, fmt.Errorf("unknown update action: %s", r.Action)
	}
}
