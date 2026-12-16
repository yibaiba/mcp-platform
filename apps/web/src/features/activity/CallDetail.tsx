import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../components/ui/sheet.js';
import {
  Action,
  Code,
  date,
  Feedback,
  Status,
  ListSkeleton,
} from '../../components/shared/Controls.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { api, type Call } from '../../lib/api.js';
import {
  callDuration,
  callEntry,
  callLocation,
  callPhase,
  type CallNames,
} from './callPresentation.js';
export function CallDetail({
  id,
  names,
  onClose,
}: {
  id: string;
  names: CallNames;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ['call', id],
    queryFn: ({ signal }) => api<Call>(`/activity/calls/${id}`, { signal }),
    refetchInterval: (state) =>
      ['running', 'waiting'].includes(state.state.data?.status ?? '') ? 5000 : false,
  });
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>调用详情</SheetTitle>
          <SheetDescription>身份、运行位置和诊断信息。</SheetDescription>
        </SheetHeader>
        <Feedback error={query.error} />
        {query.isPending ? <ListSkeleton rows={3} /> : null}
        {query.data ? <CallInformation call={query.data} names={names} /> : null}
      </SheetContent>
    </Sheet>
  );
}
function CallInformation({ call, names }: { call: Call; names: CallNames }) {
  const rows = [
    ['工具', names.tools.get(call.toolId) ?? call.toolId],
    ['Agent', call.profileId ? (names.profiles.get(call.profileId) ?? call.profileId) : '我自己'],
    ['连接', names.connections.get(call.connectionId) ?? call.connectionId],
    ['运行位置', callLocation(call, names)],
    ['调用入口', callEntry(call.entry)],
    ['执行阶段', callPhase(call.phase)],
    ['开始时间', date(call.startedAt)],
    ['结束时间', call.endedAt ? date(call.endedAt) : '尚未结束'],
    ['耗时', callDuration(call)],
  ];
  return (
    <div className="space-y-4">
      <Status value={call.status} />
      {call.error ? (
        <p className="error" role="alert">
          {call.error}
        </p>
      ) : null}
      {call.status === 'unknown' ? (
        <p>上游可能已执行。请检查实际结果，再决定是否发起新调用。</p>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2">
        {rows.map(([label, text]) => (
          <div className="contents" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-all">{text}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-4">
        <Link to="/tools" search={{ profileId: call.profileId ?? undefined, toolId: call.toolId }}>
          查看工具
        </Link>
        {call.profileId ? (
          <Link to="/profiles" search={{ workspace: call.profileId }}>
            Agent 详情
          </Link>
        ) : null}
        {call.taskId ? (
          <Link to="/tasks" search={{ task: call.taskId }}>
            关联任务
          </Link>
        ) : null}
        {['running', 'waiting'].includes(call.status) ? (
          <Action action={() => api(`/calls/${call.id}/cancel`, { method: 'POST' })}>
            请求取消此次调用
          </Action>
        ) : null}
      </div>
      <Disclosure title="关联标识与原始诊断">
        <Code
          value={{
            callId: call.id,
            toolId: call.toolId,
            profileId: call.profileId,
            taskId: call.taskId,
            connectionId: call.connectionId,
            deviceId: call.deviceId,
            bindingId: call.bindingId,
            credentialId: call.credentialId,
            correlationId: call.correlationId,
            adapter: call.adapter,
            entry: call.entry,
            phase: call.phase,
            revision: call.revision,
          }}
        />
      </Disclosure>
    </div>
  );
}
