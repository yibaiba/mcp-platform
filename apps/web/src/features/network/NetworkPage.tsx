import { PageHeader } from '../../components/shared/PageHeader.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useDraftProtection } from '../../components/shared/useDraftProtection.js';
import type { NetworkView } from '@platform/contracts';
import { api, isForbidden, json } from '../../lib/api.js';
import { Forbidden, QueryError, ListSkeleton } from '../../components/shared/Controls.js';
import { toast } from '../../components/shared/Toast.js';
import { NetworkEditor } from './NetworkEditor.js';
export default function NetworkPage() {
  const [dirty, setDirty] = useState(false);
  const protection = useDraftProtection(dirty);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['network-settings'],
    queryFn: () => api<NetworkView>('/admin/network-settings'),
  });
  if (isForbidden(query.error)) return <Forbidden title="网络与国内镜像" />;
  return (
    <>
      <PageHeader title="网络与国内镜像" />
      <QueryError error={query.error} onRetry={() => query.refetch()} />
      {query.data ? (
        <section className="panel network-panel p-5 sm:p-6">
          <NetworkEditor
            key={query.data.revision}
            initial={query.data}
            onDirtyChange={setDirty}
            save={async (value) => {
              const saved = await api<NetworkView>('/admin/network-settings', {
                method: 'PUT',
                body: json(value),
              });
              queryClient.setQueryData(['network-settings'], saved);
              void Promise.all([
                queryClient.invalidateQueries({ queryKey: ['version'] }),
                queryClient.invalidateQueries({ queryKey: ['package-update'] }),
                queryClient.invalidateQueries({ queryKey: ['network-mirror-status'] }),
              ]);
              toast.success('网络与镜像加速设置已保存');
              return saved;
            }}
            check={() => api('/admin/network-settings/check', { method: 'POST' })}
          />
        </section>
      ) : query.isPending ? (
        <ListSkeleton rows={4} />
      ) : null}
      {protection.confirmation}
    </>
  );
}
