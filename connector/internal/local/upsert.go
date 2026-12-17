package local

import (
	"context"
	"encoding/json"
	"fmt"
	"mcplatform/connector/internal/local/documents"
	"mcplatform/connector/internal/local/model"
	"mcplatform/connector/internal/local/sources"
	"mcplatform/connector/internal/local/storage"
	"os"
	"path/filepath"
	"strings"
)

// upsertMCP writes or updates a single named MCP server entry into the user-level
// configuration file for a supported client (cursor, claude, codex, pi).
// It always preserves comments & unrelated entries, backs up the previous file,
// and refuses to overwrite an existing server unless request.Confirm is true.
func (s *Service) upsertMCP(ctx context.Context, input mutation) (any, error) {
	request, op := input.Request, input.Operation
	client := strings.TrimSpace(request.ID)
	serverName := strings.TrimSpace(request.Identity)
	if client == "" {
		return nil, fmt.Errorf("client identifier is required (cursor, claude, codex, or pi)")
	}
	if serverName == "" {
		return nil, fmt.Errorf("server name is required")
	}
	if strings.ContainsAny(serverName, "/\\\x00") {
		return nil, fmt.Errorf("invalid server name")
	}

	next, err := documents.Object(request.Content)
	if err != nil {
		return nil, fmt.Errorf("MCP server config must be a JSON object: %w", err)
	}
	if len(next) == 0 {
		return nil, fmt.Errorf("MCP server config cannot be empty")
	}

	source, ok := findPrimaryMCPSource(s.options.Locations, client)
	if !ok {
		return nil, fmt.Errorf("unsupported client for direct write: %s", client)
	}

	s.addSources([]model.Source{source})
	if err := os.MkdirAll(filepath.Dir(source.Path), 0700); err != nil {
		return nil, err
	}

	var existingData []byte
	missing := false
	mode := os.FileMode(0600)
	info, statErr := os.Lstat(source.Path)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			missing = true
			if source.Format == "toml" {
				existingData = []byte("")
			} else {
				existingData = []byte("{}\n")
			}
		} else {
			return nil, statErr
		}
	} else {
		if info.Mode()&os.ModeSymlink != 0 {
			real, err := filepath.EvalSymlinks(source.Path)
			if err != nil {
				return nil, err
			}
			source.Path = real
			if realInfo, err := os.Stat(real); err == nil {
				mode = realInfo.Mode().Perm()
			}
		} else {
			mode = info.Mode().Perm()
		}
		existingData, err = os.ReadFile(source.Path)
		if err != nil {
			return nil, err
		}
		if len(strings.TrimSpace(string(existingData))) == 0 {
			if source.Format == "toml" {
				existingData = []byte("")
			} else {
				existingData = []byte("{}\n")
			}
		}
	}

	root, err := documents.Parse(existingData, source.Format)
	if err != nil {
		return nil, err
	}

	pointer := append(append([]string{}, source.Pointer...), serverName)
	_, alreadyExists := documents.At(root, pointer)
	if alreadyExists && !request.Confirm {
		return nil, fmt.Errorf("CONFLICT: MCP server %q already exists in %s; pass confirm=true to overwrite", serverName, source.Path)
	}

	var output []byte
	if alreadyExists {
		output, err = documents.Edit(existingData, source.Format, pointer, next)
	} else {
		output, err = documents.Insert(existingData, source.Format, pointer, next)
	}
	if err != nil {
		return nil, err
	}

	if op != nil {
		op.Backup, err = s.options.Store.Backup(op.ID, existingData)
		if err != nil {
			return nil, err
		}
		op.Target = source.Path
		if missing {
			op.BeforeDigest = documents.Digest(nil)
		} else {
			op.BeforeDigest = documents.Digest(existingData)
		}
		op.AfterDigest = documents.Digest(output)
		op.Phase = "prepared"
		s.state.Operations[op.ID] = *op
		if err := s.options.Store.Save(s.state); err != nil {
			return nil, err
		}
	}

	if err := storage.Atomic(source.Path, output, mode); err != nil {
		return nil, err
	}

	s.scan(ctx)

	backupPath := ""
	if op != nil {
		backupPath = op.Backup
	}
	return map[string]any{
		"client":         client,
		"name":           serverName,
		"path":           source.Path,
		"format":         source.Format,
		"replaced":       alreadyExists,
		"backup":         backupPath,
		"reloadRequired": true,
	}, nil
}

func findPrimaryMCPSource(locations sources.Locations, client string) (model.Source, bool) {
	for _, src := range sources.User(locations) {
		if src.Kind == "mcp" && src.Client == client {
			return src, true
		}
	}
	return model.Source{}, false
}

// Unused import guard for json in case callers pass RawMessage.
var _ = json.RawMessage{}
