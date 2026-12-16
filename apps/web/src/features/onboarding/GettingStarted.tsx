import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, CircleHelp } from 'lucide-react';
import { Button } from '../../components/ui/button.js';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../../components/ui/dialog.js';
import { Hint } from '../../components/ui/tooltip.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { glossary } from './glossary.js';

export const setupSteps = [
  {
    title: '添加并连接服务',
    ready: '已有连接就绪',
    to: '/connections',
    hash: 'connector-catalog',
    action: '选择服务',
    shortDescription:
      '支持内置预设（含免 Token 公开服务）、自定义 HTTP/SSE、本机设备 stdio 与内置 SSH/SFTP 文件传输。',
    description:
      '选择 GitHub、Cloudflare、Context7（免 Token 可直接体验）等内置服务，或使用自定义 HTTP/SSE、本机连接器 stdio、内置 SSH/SFTP 文件传输。保存后自动读取工具列表；可开启「锁定工具定义」防止上游静默篡改（Rug-Pull）。',
  },
  {
    title: '为 Agent 选择权限',
    ready: '已有 Agent 分配权限',
    to: '/profiles',
    hash: 'create-profile',
    action: '配置 Agent',
    shortDescription:
      '勾选允许使用的工具、文件与平台 Skills（Skills over MCP）；工具较多时可开启智能发现或 Code Mode 省 Token。',
    description:
      '为每个客户端或场景建一个 Agent，勾选授权的工具、内容与平台 Skills（勾选即通过 MCP 自动暴露）。如果授权工具较多，推荐开启免 Embedding 的「智能发现」或「Code Mode（沙箱多工具编排）」大幅降低上下文 Token 占用。',
  },
  {
    title: '复制配置到客户端',
    ready: '接入密钥已就绪',
    to: '/profiles',
    hash: 'agent-configurations',
    action: '获取接入配置',
    shortDescription:
      '生成专属接入密钥或用 OAuth 授权，一键复制 Cursor、Claude Code、Windsurf、Cline 等客户端配置。',
    description:
      '点击 Agent 旁的“接入客户端”，生成接入密钥后选择客户端并复制配置，再粘贴到客户端的 MCP 设置。密钥只显示一次；请在客户端刷新工具列表确认接通。',
  },
] as const;

export function GettingStarted({
  open: controlledOpen,
  onOpenChange,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Hint content="使用指南">
        <DialogTrigger render={<Button variant="ghost" size="icon" aria-label="使用指南" />}>
          <CircleHelp aria-hidden="true" />
        </DialogTrigger>
      </Hint>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>使用指南</DialogTitle>
        </DialogHeader>
        <ol className="divide-y">
          {setupSteps.map((step, index) => (
            <li key={step.title} className="flex gap-4 py-4 first:pt-2">
              <span
                className="flex size-7 shrink-0 items-center justify-center rounded-full border text-caption text-muted-foreground"
                aria-hidden="true"
              >
                {index + 1}
              </span>
              <div className="min-w-0 space-y-2">
                <h3>{step.title}</h3>
                <p className="text-muted-foreground">{step.description}</p>
                <Link
                  to={step.to}
                  hash={step.hash}
                  onClick={() => setOpen(false)}
                  className="inline-flex min-h-8 items-center gap-1 text-caption text-primary hover:underline"
                >
                  {step.action}
                  <ArrowUpRight size={14} aria-hidden="true" />
                </Link>
              </div>
            </li>
          ))}
        </ol>
        <div className="space-y-1 border-t pt-3 text-muted-foreground">
          <Disclosure title="怎么确认可用？">
            <p>
              到工具页选择对应 Agent
              身份，再选工具查看参数。点击“执行”会执行真实操作，请先确认参数。
            </p>
            <Link
              to="/tools"
              onClick={() => setOpen(false)}
              className="inline-flex min-h-8 items-center gap-1 text-primary hover:underline"
            >
              去工具页 <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </Disclosure>
          <Disclosure title="想管理自己电脑上 Cursor / Claude 等本机 MCP 和 Skills？">
            <p>
              在「设备」页点击「下载客户端」即可直接从当前平台下载纯 Go 原生桌面端或终端
              CLI。桌面端支持离线扫描管理本机 17 款主流 IDE/Agent 的本地 MCP 与
              Skills；配对后主动外连平台，无需开放任何入站端口。
            </p>
            <Link
              to="/devices"
              hash="download-client"
              onClick={() => setOpen(false)}
              className="inline-flex min-h-8 items-center gap-1 text-primary hover:underline"
            >
              去下载客户端 <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </Disclosure>
          <Disclosure title="怎么安全接入内网 Linux 服务器文件或命令？">
            <p>
              仅需文件传输时，优先使用管理员专属的「内置 SSH/SFTP 文件传输」（无需远端安装任何程序、不执行
              Shell、强制根目录白名单与默认只读、下载自动落入平台产物库）。需要执行远端命令时，可使用管理员专属
              ssh-stdio 模式，或更安全地在目标机部署连接器 / SSH 反向隧道。
            </p>
            <Link
              to="/connections"
              hash="sftp"
              onClick={() => setOpen(false)}
              className="inline-flex min-h-8 items-center gap-1 text-primary hover:underline"
            >
              去配置内置 SFTP <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </Disclosure>
          <Disclosure title="工具太多占 Token，或担心上游静默篡改工具定义？">
            <p>
              在 Agent 详情点击「开启智能发现 / Code Mode」即可启用免 Embedding
              的本地词法按需搜索，或开启 Code Mode
              在隔离沙箱内一次编排调用多个工具。连接设置中开启「锁定工具定义」后，上游擅自修改工具描述或参数（Rug-Pull）时会自动暂停调用等待人工复核。
            </p>
          </Disclosure>
          <Disclosure title="设备和模型需要配置吗？">
            <p>
              远程服务不用配对设备；只有工具要在另一台电脑上运行时才去“设备”页。连接、授权和工具测试无需模型，内置
              Agent 推理才需要模型配置。
            </p>
          </Disclosure>
          <Disclosure title="想接同一服务的多个账号？">
            <p>在添加连接时再次选择同一服务并分别命名，再为不同 Agent 选择对应连接的工具。</p>
          </Disclosure>
          <Disclosure title="术语表：界面里的词是什么意思？">
            <dl className="glossary-list">
              {glossary.map((entry) => (
                <div key={entry.term}>
                  <dt>{entry.term}</dt>
                  <dd>
                    {entry.meaning}
                    <small>旧称：{entry.was}</small>
                  </dd>
                </div>
              ))}
            </dl>
          </Disclosure>
        </div>
      </DialogContent>
    </Dialog>
  );
}
