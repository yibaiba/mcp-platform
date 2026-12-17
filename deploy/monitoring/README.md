# Prometheus & Grafana 监控模板

本目录提供与 MCP Platform `/metrics` 端点 100% 对齐的开箱即用监控配置，覆盖调用吞吐/SLA、`o200k_base` 省 Token 压缩比、P50/P95/P99 延迟、AI 安全防火墙（审批/DLP/配额/熔断）以及防 Rug-Pull 锁定状态。

## 3 步快速接入

### 1. 在 MCP Platform 开启 `/metrics`

在根目录 `.env` 或 Docker Compose 环境变量中配置（`METRICS_TOKEN` 长度需 ≥ 32 位随机字符）：

```env
METRICS_ENABLED=true
METRICS_TOKEN=replace-with-a-strong-random-token-at-least-32-chars
```

重启服务后验证：

```sh
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:4300/metrics
```

### 2. 配置 Prometheus 抓取与告警规则

- 参考 [prometheus.yml.example](prometheus.yml.example) 将抓取任务与 `rule_files` 合并到你的 Prometheus 配置；
- 将 [prometheus-alerts.yml](prometheus-alerts.yml) 挂载到 Prometheus（内置 6 条告警：Rug-Pull 漂移、审批积压、工具自动熔断、DLP 阻断、高失败率、高 P95 延迟）。

### 3. 导入 Grafana 大盘

1. 打开 Grafana → **Dashboards → New → Import**；
2. 上传或粘贴 [grafana-dashboard.json](grafana-dashboard.json)；
3. 选择你的 Prometheus 数据源即可直接看到 4 大分区（总览 SLA、省 Token 引擎、安全防火墙/配额/熔断、延迟直方图）。
