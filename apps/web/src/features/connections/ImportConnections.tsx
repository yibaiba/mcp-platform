import { useEffect, useState } from 'react';
import type { Connection, Device } from '../../lib/api.js';
import { Button } from '../../components/ui/button.js';
import { BundlePanel } from '../bundles/BundlePanel.js';
import { OpenApiPanel } from './OpenApiPanel.js';
import { ImportPanel } from './ImportPanel.js';

export type ImportMethod = 'mcpb' | 'openapi' | 'json';

const methods = [
  ['mcpb', '扩展包（.mcpb）'],
  ['openapi', 'OpenAPI 文档'],
  ['json', 'MCP 配置 JSON'],
] as const;

export function ImportConnections({
  devices,
  connections,
  initialMethod = 'mcpb',
}: {
  devices: Device[];
  connections: Connection[];
  initialMethod?: ImportMethod;
}) {
  const [method, setMethod] = useState<ImportMethod>(initialMethod);
  useEffect(() => {
    setMethod(initialMethod);
  }, [initialMethod]);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2" role="group" aria-label="导入方式">
        {methods.map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={method === key ? 'secondary' : 'ghost'}
            aria-pressed={method === key}
            onClick={() => setMethod(key)}
          >
            {label}
          </Button>
        ))}
      </div>
      <div hidden={method !== 'mcpb'}>
        <BundlePanel devices={devices} connections={connections} defaultOpen />
      </div>
      <div hidden={method !== 'openapi'}>
        <OpenApiPanel defaultOpen />
      </div>
      <div hidden={method !== 'json'}>
        <ImportPanel devices={devices} defaultOpen />
      </div>
    </div>
  );
}
