import { Link, useRouterState } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { api, type PendingToolReview } from '../../lib/api.js';
import { sectionFor, sections } from './navigation.js';
import { useSlidingIndicator } from './useSlidingIndicator.js';

export function WorkspaceNavigation({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const current = sectionFor(pathname);
  const indicator = useSlidingIndicator<HTMLElement>('a.active', current?.to);
  const pendingReviews = useQuery({
    queryKey: ['pending-tool-reviews'],
    queryFn: () => api<PendingToolReview[]>('/tools/pending-reviews'),
    staleTime: 30_000,
  });
  const pendingApprovals = useQuery({
    queryKey: ['permission-requests'],
    queryFn: () => api<{ id: string; status: string }[]>('/permission-requests'),
    staleTime: 30_000,
  });
  const pendingGuardrails = useQuery({
    queryKey: ['guardrails-approvals'],
    queryFn: () => api<{ id: string }[]>('/guardrails/approvals'),
    refetchInterval: 5_000,
  });
  const reviewCount = pendingReviews.data?.length ?? 0;
  const guardrailCount = pendingGuardrails.data?.length ?? 0;
  const approvalCount =
    pendingApprovals.data?.filter((item) => item.status === 'pending').length ?? 0;
  const totalAttention = reviewCount + approvalCount + guardrailCount;

  return (
    <nav
      aria-label="主导航"
      className="workspace-navigation"
      ref={indicator.ref}
      data-indicator={indicator.style ? '' : undefined}
    >
      <span
        aria-hidden="true"
        className="nav-indicator"
        data-ready={indicator.ready ? '' : undefined}
        style={indicator.style}
        hidden={!indicator.style}
      />
      {sections.map((section) => {
        const Icon = section.icon;
        const active = current?.to === section.to;
        const count =
          section.to === '/tools'
            ? reviewCount + guardrailCount
            : section.to === '/'
              ? totalAttention
              : 0;
        return (
          <Link
            key={section.to}
            to={section.to}
            onClick={onNavigate}
            className={active ? 'active' : undefined}
            aria-current={active ? 'page' : undefined}
          >
            <Icon size={18} aria-hidden="true" />
            <span className="grow">{section.label}</span>
            {count > 0 ? (
              <span
                aria-label={`${count} 项待处理`}
                className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-amber-700 dark:text-amber-300"
              >
                {count}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
