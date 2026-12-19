package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"mcplatform/connector/internal/agent"
	"mcplatform/connector/internal/config"
	"mcplatform/connector/internal/connectorruntime"
	"mcplatform/connector/internal/network"
	"mcplatform/connector/internal/selfupdate"
	"net/http"
	"os"
	"time"
)

func runUpdateCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: connector update check|apply|rollback [--version vX.Y.Z] [--config path] [--data-dir dir] [--ca-cert path] [--json]")
	}
	sub := args[0]
	flags := flag.NewFlagSet("update "+sub, flag.ContinueOnError)
	version := flags.String("version", "", "target release version (e.g. v0.4.3)")
	configPath := flags.String("config", "connector.json", "configuration path")
	dataDirFlag := flags.String("data-dir", "", "absolute local management storage directory")
	caCert := flags.String("ca-cert", "", "additional platform CA certificate PEM file")
	asJSON := flags.Bool("json", false, "output JSON")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}

	baseClient, err := newHTTPClient(*caCert)
	if err != nil {
		return err
	}
	baseClient.Timeout = 5 * time.Minute

	var netStore *network.Store
	if home, err := os.UserHomeDir(); err == nil {
		cfg, _ := config.Load(*configPath)
		if dataDir, err := connectorruntime.DataDir(home, *dataDirFlag, cfg); err == nil {
			if st, err := network.Open(dataDir); err == nil {
				netStore = st
				clientCopy := *baseClient
				transport := clientCopy.Transport
				if transport == nil {
					transport = http.DefaultTransport
				}
				clientCopy.Transport = &network.Transport{Store: st, Base: transport}
				baseClient = &clientCopy
			}
		}
	}

	svc := selfupdate.New(selfupdate.Options{
		CurrentVersion: agent.Version,
		Client:         baseClient,
		Network:        netStore,
	})

	var st selfupdate.Status
	switch sub {
	case "check":
		st, err = svc.Check(ctx, true)
	case "apply":
		st, err = svc.Apply(ctx, *version)
	case "rollback":
		st, err = svc.Rollback(ctx, *version)
	default:
		return fmt.Errorf("unknown update subcommand %q (expected check, apply, or rollback)", sub)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(st)
		return err
	}
	if err != nil {
		return err
	}

	switch sub {
	case "check":
		fmt.Printf("当前版本: %s\n", st.CurrentVersion)
		if st.LatestVersion != "" {
			fmt.Printf("最新稳定版: %s\n", st.LatestVersion)
		}
		if st.HasUpdate {
			fmt.Println("状态: 有新版本可用，可运行 `connector update apply` 升级")
		} else {
			fmt.Println("状态: 已是最新稳定版本")
		}
		if !st.CanSelfUpdate && st.Reason != "" {
			fmt.Printf("自更新提示: %s\n", st.Reason)
		}
		if st.HasBackup {
			fmt.Printf("本地备份: %s (可运行 `connector update rollback` 离线回退)\n", st.BackupPath)
		}
		if len(st.RollbackVersions) > 0 {
			fmt.Print("可回退历史稳定版本:")
			for _, rv := range st.RollbackVersions {
				fmt.Printf(" %s", rv.Version)
			}
			fmt.Println()
		}
	case "apply":
		fmt.Printf("已校验 SHA-256 并原子替换至 %s（原版本已备份至 %s）。\n请重启连接器或系统服务使新版本生效。\n", st.TargetVersion, st.BackupPath)
	case "rollback":
		if *version == "" {
			fmt.Println("已从本地 .backup 备份原子恢复上一版本。请重启连接器或系统服务生效。")
		} else {
			fmt.Printf("已校验 SHA-256 并回退至 %s。请重启连接器或系统服务生效。\n", st.TargetVersion)
		}
	}
	return nil
}
