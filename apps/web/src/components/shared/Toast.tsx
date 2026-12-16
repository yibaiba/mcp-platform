import { useSyncExternalStore } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { Button } from '../ui/button.js';

export type ToastTone = 'success' | 'error' | 'info';
type ToastItem = { id: number; tone: ToastTone; message: string };

const MAX_TOASTS = 4;
const TOAST_TTL_MS = 3200;

let nextId = 1;
let items: ToastItem[] = [];
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit() {
  for (const listener of listeners) listener();
}

function dismissToast(id: number) {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
  const next = items.filter((item) => item.id !== id);
  if (next.length === items.length) return;
  items = next;
  emit();
}

function pushToast(tone: ToastTone, message: string) {
  const trimmed = message.trim();
  if (!trimmed) return;
  const id = nextId++;
  items = [...items.slice(-(MAX_TOASTS - 1)), { id, tone, message: trimmed }];
  const timer = setTimeout(() => dismissToast(id), TOAST_TTL_MS);
  timers.set(id, timer);
  emit();
}

export const toast = {
  success: (message: string) => pushToast('success', message),
  error: (message: string) => pushToast('error', message),
  info: (message: string) => pushToast('info', message),
  dismiss: dismissToast,
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => items;

export function Toaster() {
  const active = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!active.length) return null;
  return (
    <div
      aria-live="polite"
      aria-label="操作提示"
      className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[min(380px,calc(100vw-2rem))] flex-col gap-2"
    >
      {active.map((item) => {
        const Icon =
          item.tone === 'success' ? CircleCheck : item.tone === 'error' ? CircleAlert : Info;
        const toneClass =
          item.tone === 'success'
            ? 'border-emerald-500/40 bg-card text-foreground'
            : item.tone === 'error'
              ? 'border-destructive/50 bg-card text-destructive'
              : 'border-border bg-card text-foreground';
        return (
          <div
            key={item.id}
            role={item.tone === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm shadow-lg ${toneClass}`}
          >
            <Icon
              size={16}
              aria-hidden="true"
              className={`mt-0.5 shrink-0 ${item.tone === 'success' ? 'text-emerald-600 dark:text-emerald-400' : ''}`}
            />
            <span className="min-w-0 flex-1 break-words">{item.message}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭提示"
              className="-my-1 -mr-1.5 size-6 shrink-0"
              onClick={() => dismissToast(item.id)}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
