import { useMemo, useState } from 'react';
import { toolAnnotations, toolSafety } from '@platform/contracts';
import { Search, X } from 'lucide-react';
import {
  SafetyChoice,
  SafetyToolbar,
  useToolSelection,
} from '../../components/shared/ToolSafety.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import type { Tool } from '../../lib/api.js';
import { appInfo } from './ContentGrants.js';

export function ToolGrants({
  tools,
  selected,
  connectionNames,
  connectionId,
  creating,
}: {
  tools: readonly Tool[];
  selected: readonly string[];
  connectionNames: ReadonlyMap<string, string>;
  connectionId?: string;
  /** A new Agent: the focused connection's tools arrive already checked. */
  creating?: boolean;
}) {
  const selection = useToolSelection(selected);
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const labelled = useMemo(
    () =>
      tools.map((tool) => ({
        tool,
        id: tool.id,
        name: tool.name,
        connectionName: connectionNames.get(tool.connectionId) ?? '未知连接',
        safety: toolSafety(toolAnnotations(tool.definition)),
      })),
    [tools, connectionNames],
  );

  const matchesQuery = (item: (typeof labelled)[number]) => {
    if (!normalizedQuery) return true;
    const haystack = [
      item.name,
      item.tool.exposedName,
      item.tool.definition.description,
      item.connectionName,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
    return haystack.includes(normalizedQuery);
  };

  const renderChoices = (items: typeof labelled) =>
    items.map((item) => {
      const visible = matchesQuery(item);
      // Keep filtered-out rows mounted with `hidden` so checked tools stay submitted in FormData.
      return (
        <div key={item.id} hidden={!visible}>
          <SafetyChoice tool={item} name="toolId" selection={selection}>
            <span>
              <strong>{item.name}</strong>
              <small>{item.connectionName}</small>
              {appInfo(item.tool) ? (
                <small>
                  {appInfo(item.tool)?.resourceUri
                    ? `App UI：${appInfo(item.tool)?.resourceUri} · `
                    : ''}
                  {appInfo(item.tool)?.visibility?.includes('app') &&
                  !appInfo(item.tool)?.visibility?.includes('model')
                    ? '仅 App 可用，不提供给模型'
                    : '可供模型调用'}
                </small>
              ) : null}
            </span>
          </SafetyChoice>
        </div>
      );
    });

  const groupedByConnection = useMemo(() => {
    const map = new Map<string, { name: string; items: typeof labelled }>();
    for (const item of labelled) {
      const group = map.get(item.tool.connectionId);
      if (group) group.items.push(item);
      else map.set(item.tool.connectionId, { name: item.connectionName, items: [item] });
    }
    return [...map.entries()].map(([id, group]) => ({ id, ...group }));
  }, [labelled]);

  const focused = labelled.filter((item) => item.tool.connectionId === connectionId);
  const others = labelled.filter((item) => item.tool.connectionId !== connectionId);
  const focusedName = connectionNames.get(connectionId ?? '') ?? '所选连接';
  const matchedCount = labelled.filter(matchesQuery).length;

  const toggleGroup = (items: typeof labelled, selectAll: boolean) => {
    const ids = new Set(items.map((item) => item.id));
    if (selectAll) {
      selection.replace([...selection.selected, ...ids]);
    } else {
      selection.replace(selection.selected.filter((id) => !ids.has(id)));
    }
  };

  return (
    <fieldset>
      <legend>
        允许访问的工具（已选 {selection.selected.length} / {tools.length}）
      </legend>
      {tools.length > 5 ? (
        <div className="relative mb-2">
          <Search
            size={14}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="筛选工具"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="按工具名、描述或所属连接筛选…"
            className="pr-8 pl-9"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空工具筛选"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      {normalizedQuery && matchedCount === 0 ? (
        <p className="text-xs text-muted-foreground">没有匹配「{query.trim()}」的工具（已勾选的工具仍会保留）。</p>
      ) : null}
      {connectionId ? (
        <>
          <p className="text-sm text-muted-foreground">
            {creating && focused.length
              ? `已默认勾选「${focusedName}」的全部工具，可取消不需要的；仅勾选的工具会获授权。`
              : `优先展示「${focusedName}」的工具，仅勾选的工具会获授权。`}
          </p>
          <SafetyToolbar
            tools={focused}
            selection={selection}
            scope={`「${focusedName}」`}
            selectAllLabel="勾选这个连接的全部工具"
          />
          {renderChoices(focused)}
          {!focused.length ? (
            <small>该连接还没有可用工具，请先完成授权并刷新工具列表。</small>
          ) : null}
          {others.length ? (
            <Disclosure
              keepMounted
              defaultOpen={Boolean(normalizedQuery)}
              title={`其他连接的工具（${others.length}）`}
            >
              {renderChoices(others)}
            </Disclosure>
          ) : null}
        </>
      ) : groupedByConnection.length > 1 ? (
        <>
          <SafetyToolbar tools={labelled} selection={selection} />
          <div className="mt-2 space-y-2">
            {groupedByConnection.map((group) => {
              const selectedInGroup = group.items.filter((item) => selection.has(item.id)).length;
              const visibleInGroup = group.items.filter(matchesQuery).length;
              return (
                <div key={group.id} hidden={Boolean(normalizedQuery && visibleInGroup === 0)}>
                  <Disclosure
                    keepMounted
                    defaultOpen={groupedByConnection.length <= 3 || Boolean(normalizedQuery)}
                    title={`${group.name}（已选 ${selectedInGroup} / ${group.items.length}）`}
                  >
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => toggleGroup(group.items, true)}
                      >
                        全选此连接
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={selectedInGroup === 0}
                        onClick={() => toggleGroup(group.items, false)}
                      >
                        清空此连接
                      </Button>
                    </div>
                    {renderChoices(group.items)}
                  </Disclosure>
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <>
          <SafetyToolbar tools={labelled} selection={selection} />
          {renderChoices(labelled)}
        </>
      )}
      {!tools.length ? <small>先添加连接并刷新工具列表。</small> : null}
    </fieldset>
  );
}
