import { ShieldAlert } from 'lucide-react';

/** Prominent security notice shown when creating or editing a built-in SFTP file transfer MCP. */
export function SftpRiskBanner({ compact = false }: { compact?: boolean }) {
  return (
    <div
      role="alert"
      data-testid="sftp-risk-warning"
      className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3.5 text-sm space-y-2 sm:col-span-2"
    >
      <div className="flex items-start gap-2 text-amber-700 dark:text-amber-300 font-medium">
        <ShieldAlert size={18} aria-hidden="true" className="mt-0.5 shrink-0" />
        <span>内置 SSH/SFTP 文件传输 MCP 安全说明（仅管理员可用）</span>
      </div>
      {compact ? (
        <p className="m-0 text-xs text-muted-foreground leading-relaxed">
          仅通过 SFTP 协议访问根目录白名单内的文件，不执行远端 Shell 命令；下载文件自动存入平台产物库。请仅使用受限专用低权限账号与独立私钥，并建议固定{' '}
          <code>known_hosts</code> 主机指纹。
        </p>
      ) : (
        <ul className="m-0 list-disc pl-5 space-y-1 text-xs text-muted-foreground leading-relaxed">
          <li>
            <strong className="text-foreground">零远端安装、不执行 Shell</strong>
            ：目标服务器无需安装 Node/Python/MCP；只使用标准 SFTP 子系统传输文件，兼容远端{' '}
            <code>ForceCommand internal-sftp</code> 受限账号。
          </li>
          <li>
            <strong className="text-foreground">私钥托管风险</strong>：SSH
            私钥加密保存在平台数据库中，保存后不可再查看，导出配置自动转为 <code>secretRef</code>。
            <strong className="text-destructive">严禁上传个人主力密钥或 root 私钥</strong>
            ，请为文件传输创建专用受限子账号与专用密钥。
          </li>
          <li>
            <strong className="text-foreground">目录沙箱与默认只读</strong>
            ：所有路径严格锁定在「根目录白名单（<code>rootDir</code>）」内，后端校验真实路径防{' '}
            <code>..</code> 与软链接越权；默认开启「只读模式」（仅列目录/查信息/读文本/下载到产物库），关闭后才开放上传、建目录、重命名与删除单文件。
          </li>
          <li>
            <strong className="text-foreground">主机指纹校验（防中间人攻击）</strong>
            ：强烈建议填写目标主机 <code>known_hosts</code> 公钥行（<code>ssh-keyscan -p &lt;端口&gt; &lt;主机&gt;</code>）；勾选「首次自动信任（TOFU）」仅限可信内网。
          </li>
        </ul>
      )}
    </div>
  );
}
