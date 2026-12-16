import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Button } from '../ui/button.js';
export function Disclosure({
  title,
  children,
  className,
  defaultOpen,
  open,
  onOpenChange,
  keepMounted = false,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Keep collapsed children mounted (e.g., hidden inputs that must remain in FormData). */
  keepMounted?: boolean;
}) {
  return (
    <Collapsible
      className={className}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
    >
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="group h-auto justify-start px-0 text-muted-foreground"
          />
        }
      >
        <ChevronDown className="size-4 -rotate-90 group-data-panel-open:rotate-0" />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted={keepMounted} className="pt-4 data-closed:hidden">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
