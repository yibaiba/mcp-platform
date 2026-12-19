import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  ExternalLink,
  History,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { safeHttpUrl } from '../../lib/url.js';

type ConnectorRollbackVersion = {
  version: string;
  publishedAt?: string;
  htmlUrl: string;
};

type ConnectorUpdateStatus = {
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  canSelfUpdate: boolean;
  reason?: string;
  hasBackup: boolean;
  backupPath?: string;
  needRestart: boolean;
  updating: boolean;
  phase: string;
  targetVersion?: string;
  error?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string;
  checkedAt?: string;
  rollbackVersions: ConnectorRollbackVersion[];
};

async function callLocalUpdate<T>(
  csrf: string,
  action: 'update.status' | 'update.check' | 'update.apply' | 'update.rollback' | 'update.restart',
  content?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch('/local-api/v1/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(content ? { action, content } : { action }),
  });
  const raw = await response.text();
  let data: Record<string, unknown> = {};
  if (raw) {
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`请求失败 (${response.status})`);
    }
  }
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `请求失败 (${response.status})`);
  }
  return data as T;
}

const LOCAL_PHASE_LABELS: Record<string, string> = {
  checking: '正在查询 GitHub Release…',
  verifying_checksums: '正在拉取并核对 SHA256SUMS…',
  downloading: '正在下载并实时校验 SHA-256…',
  replacing: '正在原子替换可执行文件并保留 .backup…',
  rollback: '正在恢复本地 .backup 副本…',
  need_restart: '替换完成，等待重启生效',
  failed: '更新失败',
};

export function LocalVersionBadge({ csrf }: { csrf: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ConnectorUpdateStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [showRollback, setShowRollback] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    void callLocalUpdate<ConnectorUpdateStatus>(csrf, 'update.status')
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch(() => {
        // Ignore initial load failure if older connector binary is serving.
      });
    return () => {
      active = false;
    };
  }, [csrf]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!status?.updating) return;
    let active = true;
    const timer = window.setInterval(() => {
      void callLocalUpdate<ConnectorUpdateStatus>(csrf, 'update.status')
        .then((next) => {
          if (!active) return;
          setStatus(next);
          if (!next.updating) {
            if (next.error) {
              setMessage('');
              setError(next.error);
            } else if (next.needRestart) {
              setError('');
              setMessage(
                next.targetVersion === 'backup'
                  ? '已从本地 .backup 原子恢复上一版本，请重启生效。'
                  : `已校验 SHA-256 并替换至 ${next.targetVersion ?? next.latestVersion ?? '目标版本'}，请重启生效。`,
              );
            }
          }
        })
        .catch(() => {
          // Keep polling until the background task finishes.
        });
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [csrf, status?.updating]);

  async function runAction(
    label: string,
    action: 'update.check' | 'update.apply' | 'update.rollback',
    content?: Record<string, unknown>,
  ) {
    setBusy(label);
    setError('');
    setMessage('');
    try {
      const next = await callLocalUpdate<ConnectorUpdateStatus>(csrf, action, content);
      setStatus(next);
      if (next.updating) {
        setMessage('已在后台启动更新任务，关闭弹窗或慢速网络不会中断下载…');
      } else if (action === 'update.apply') {
        setMessage(`已校验 SHA-256 并替换至 ${next.targetVersion ?? next.latestVersion ?? '最新版本'}，请重启生效。`);
      } else if (action === 'update.rollback') {
        setMessage('已完成版本回退，请重启连接器生效。');
      } else if (next.hasUpdate) {
        setMessage(`发现新版本 ${next.latestVersion}`);
      } else {
        setMessage('当前连接器已是最新稳定版本');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(null);
    }
  }

  async function handleRestart() {
    setRestarting(true);
    setError('');
    setMessage('正在优雅退出连接器；若由系统服务守护将自动拉起，否则请重新打开连接器。');
    try {
      await callLocalUpdate(csrf, 'update.restart');
    } catch (err) {
      setRestarting(false);
      setError(err instanceof Error ? err.message : '重启失败');
    }
  }

  if (!status) return null;

  const versionText = status.currentVersion.startsWith('v')
    ? status.currentVersion
    : `v${status.currentVersion}`;
  const locked = busy !== null || restarting || status.updating;
  const highlight = status.hasUpdate || status.needRestart;
  const releaseHref = status.releaseUrl ? safeHttpUrl(status.releaseUrl) : undefined;

  return (
    <div className="local-version-wrap" ref={rootRef}>
      <button
        type="button"
        className={`local-version-trigger${highlight ? ' is-highlight' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !status.checkedAt && !busy) {
            void runAction('正在检查更新…', 'update.check', { force: false });
          }
        }}
      >
        <span className="local-version-code">{versionText}</span>
        {highlight ? <span className="local-version-dot" aria-label="有更新或待重启" /> : null}
      </button>

      {open ? (
        <div className="local-version-popover" role="dialog" aria-label="连接器版本与更新">
          <div className="local-version-head">
            <div>
              <strong>连接器 {versionText}</strong>
              {status.latestVersion ? (
                <span className="local-version-sub">最新稳定版：{status.latestVersion}</span>
              ) : null}
            </div>
            <button
              type="button"
              className="local-version-icon-btn"
              disabled={locked}
              title="强制检查 GitHub Release 更新"
              onClick={() => void runAction('正在检查更新…', 'update.check', { force: true })}
            >
              <RefreshCw size={14} className={busy === '正在检查更新…' ? 'spin' : undefined} />
            </button>
          </div>

          {error || status.error ? (
            <div className="local-version-alert is-error" role="alert">
              <AlertTriangle size={14} />
              <span>{error || status.error}</span>
            </div>
          ) : null}

          {message ? (
            <div className="local-version-alert is-info" role="status">
              <span>{message}</span>
            </div>
          ) : null}

          {status.needRestart ? (
            <div className="local-version-card is-amber">
              <p>二进制文件已原子替换完成，重启后生效。</p>
              <button
                type="button"
                className="local-version-primary"
                disabled={restarting}
                onClick={() => void handleRestart()}
              >
                {restarting ? (
                  <>
                    <LoaderCircle size={14} className="spin" /> 正在重启…
                  </>
                ) : (
                  <>
                    <RotateCcw size={14} /> 立即重启连接器
                  </>
                )}
              </button>
            </div>
          ) : status.updating || busy ? (
            <div className="local-version-card">
              <LoaderCircle size={14} className="spin" />{' '}
              {status.updating ? (LOCAL_PHASE_LABELS[status.phase] ?? '正在执行更新…') : busy}
            </div>
          ) : status.hasUpdate ? (
            <div className="local-version-card is-amber">
              <p>发现新版本 {status.latestVersion}（SHA-256 强制校验 + 自动备份原二进制）</p>
              {status.canSelfUpdate ? (
                <button
                  type="button"
                  className="local-version-primary"
                  onClick={() => void runAction('正在下载校验并更新…', 'update.apply')}
                >
                  <ArrowDownToLine size={14} /> 一键更新至 {status.latestVersion}
                </button>
              ) : (
                <p className="local-version-muted">{status.reason}</p>
              )}
              {releaseHref ? (
                <a href={releaseHref} target="_blank" rel="noopener noreferrer" className="local-version-link">
                  查看 GitHub Release 与安装包 <ExternalLink size={12} />
                </a>
              ) : null}
            </div>
          ) : (
            <div className="local-version-card">
              <span className="local-version-ok">
                <Check size={14} /> 当前已是最新稳定版本
              </span>
              {!status.canSelfUpdate && status.reason ? (
                <p className="local-version-muted">{status.reason}</p>
              ) : null}
            </div>
          )}

          {status.hasBackup || status.rollbackVersions.length > 0 ? (
            <div className="local-version-rollback">
              <button
                type="button"
                className="local-version-collapse"
                onClick={() => setShowRollback((v) => !v)}
              >
                <span>
                  <History size={13} /> 版本回退
                </span>
                <ChevronDown size={14} className={showRollback ? 'rotated' : undefined} />
              </button>

              {showRollback ? (
                <div className="local-version-rollback-body">
                  {status.hasBackup && status.canSelfUpdate ? (
                    <button
                      type="button"
                      className="local-version-secondary"
                      disabled={locked}
                      onClick={() => void runAction('正在恢复本地备份…', 'update.rollback')}
                    >
                      <RotateCcw size={13} /> 从本地 .backup 离线恢复上一版本
                    </button>
                  ) : null}

                  {status.rollbackVersions.map((item) => (
                    <div key={item.version} className="local-version-row">
                      <span>{item.version}</span>
                      {status.canSelfUpdate ? (
                        <button
                          type="button"
                          className="local-version-mini"
                          disabled={locked}
                          onClick={() =>
                            void runAction(`正在回退至 ${item.version}…`, 'update.rollback', {
                              version: item.version,
                            })
                          }
                        >
                          回退到此版
                        </button>
                      ) : safeHttpUrl(item.htmlUrl) ? (
                        <a href={safeHttpUrl(item.htmlUrl)} target="_blank" rel="noopener noreferrer">
                          下载
                        </a>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
