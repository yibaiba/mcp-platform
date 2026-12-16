export type ActivitySearch = {
  from?: string;
  before?: string;
  profileId?: string;
  taskId?: string;
  connectionId?: string;
  deviceId?: string;
  toolId?: string;
  status?: string;
  callId?: string;
};
const optStr = (value: unknown) => (typeof value === 'string' ? value : undefined);
export function parseActivitySearch(search: Record<string, unknown>): ActivitySearch {
  const result: ActivitySearch = {};
  for (const key of [
    'from',
    'before',
    'profileId',
    'taskId',
    'connectionId',
    'deviceId',
    'toolId',
    'status',
    'callId',
  ] as const) {
    const value = optStr(search[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}
export const callStatuses = [
  { id: 'running', name: '执行中' },
  { id: 'waiting', name: '等待上游交互' },
  { id: 'succeeded', name: '成功' },
  { id: 'tool_error', name: '工具返回错误' },
  { id: 'failed', name: '失败' },
  { id: 'unknown', name: '结果未知' },
  { id: 'cancelled', name: '已取消' },
];
