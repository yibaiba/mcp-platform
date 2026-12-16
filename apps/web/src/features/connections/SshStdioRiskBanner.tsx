import { ShieldAlert } from 'lucide-react';

/** Prominent security risk warning shown whenever configuring or editing an ssh-stdio connection. */
export function SshStdioRiskBanner({ compact = false }: { compact?: boolean }) {
  return (
    <div
      role="alert"
      data-testid="ssh-stdio-risk-warning"
      className="rounded-lg border border-destructive/50 bg-destructive/5 p-3.5 text-sm space-y-2 sm:col-span-2"
    >
      <div className="flex items-start gap-2 text-destructive font-medium">
        <ShieldAlert size={18} aria-hidden="true" className="mt-0.5 shrink-0" />
        <span>安全风险提醒：平台保管 SSH 私钥主动连出（ssh-stdio · 仅管理员可用）</span>
      </div>
      {compact ? (
        <p className="m-0 text-xs text-muted-foreground leading-relaxed">
          平台使用加密存储的 SSH 私钥主动登录目标主机执行命令。请仅使用受限专用低权限账号与专用密钥，避免暴露公网 SSH 端口，并建议固定{' '}
          <code>known_hosts</code> 指纹防中间人攻击；如需零私钥托管、零入站端口，请优先改用「设备连接器」。
        </p>
      ) : (
        <ul className="m-0 list-disc pl-5 space-y-1 text-xs text-muted-foreground leading-relaxed">
          <li>
            <strong className="text-foreground">私钥托管风险</strong>：SSH
            私钥会加密保存在平台数据库中。若平台服务器或主密钥泄露，攻击者可凭该私钥登录目标主机。
            <strong className="text-destructive">严禁上传个人主力密钥或 root 私钥</strong>
            ，请创建专用低权限子账号与独立密钥（建议配合 <code>authorized_keys</code> 限制命令与来源 IP）。
          </li>
          <li>
            <strong className="text-foreground">网络暴露面</strong>
            ：平台服务器需主动连通目标主机 SSH 端口；请限制在内网 / VPN / 防火墙白名单内访问，切勿将 SSH 端口裸露到公网。
          </li>
          <li>
            <strong className="text-foreground">主机指纹校验（防中间人攻击）</strong>
            ：强烈建议填写目标主机 <code>known_hosts</code> 公钥行（可通过{' '}
            <code>ssh-keyscan -p &lt;端口&gt; &lt;主机&gt;</code> 获取）；勾选「首次自动信任（TOFU）」在不受信任网络下存在中间人劫持风险。
          </li>
          <li>
            <strong className="text-foreground">更安全的替代方案</strong>
            ：如接入个人电脑或追求「零私钥托管、零入站端口」，请优先使用「我的设备（设备连接器）」或「设备 → SSH 反向隧道」。
          </li>
          <li>
            <strong className="text-foreground">平台保护措施</strong>
            ：私钥加密入库、保存后不可再查看、诊断日志自动脱敏、批量导出时自动替换为{' '}
            <code>secretRef</code>。
          </li>
        </ul>
      )}
    </div>
  );
}
