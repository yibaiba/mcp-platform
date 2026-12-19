import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { CheckIcon, MinusIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

type CheckboxProps = Omit<
  ComponentProps<'input'>,
  'type' | 'checked' | 'defaultChecked' | 'onChange' | 'value'
> & {
  checked?: boolean;
  defaultChecked?: boolean;
  indeterminate?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  value?: string;
};

/**
 * Single semantic native `<input type="checkbox">` with custom visual chrome.
 * Avoids dual-node (`role="checkbox"` + hidden `<input>`) accessibility tree duplication
 * while preserving native `<label htmlFor>`, keyboard Space, and FormData behavior.
 */
function Checkbox({
  className,
  checked,
  defaultChecked = false,
  indeterminate = false,
  onCheckedChange,
  disabled,
  readOnly,
  ref,
  ...props
}: CheckboxProps) {
  const isControlled = checked !== undefined;
  const [uncontrolledChecked, setUncontrolledChecked] = useState(Boolean(defaultChecked));
  const isChecked = isControlled ? checked : uncontrolledChecked;
  const localRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (localRef.current) {
      localRef.current.indeterminate = Boolean(indeterminate);
    }
  }, [indeterminate]);

  return (
    <span
      data-slot="checkbox"
      data-checked={isChecked ? '' : undefined}
      data-indeterminate={indeterminate ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      className={cn(
        'border-input dark:bg-input/30 data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary data-checked:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground data-indeterminate:border-primary has-[[aria-invalid=true]]:border-destructive dark:has-[[aria-invalid=true]]:border-destructive/50 has-[:focus-visible]:border-ring has-[:focus-visible]:ring-ring/50 has-[[aria-invalid=true]]:ring-destructive/20 dark:has-[[aria-invalid=true]]:ring-destructive/40 flex size-4 items-center justify-center rounded-sm border transition-colors group-has-disabled/field:opacity-50 has-[:focus-visible]:ring-2 has-[[aria-invalid=true]]:ring-1 peer relative shrink-0 data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
      style={{ position: 'relative' }}
    >
      <input
        ref={(node) => {
          localRef.current = node;
          if (typeof ref === 'function') ref(node);
          else if (ref) ref.current = node;
        }}
        type="checkbox"
        checked={isControlled ? checked : undefined}
        defaultChecked={!isControlled ? defaultChecked : undefined}
        disabled={disabled}
        readOnly={readOnly}
        onChange={(event) => {
          if (readOnly) {
            event.preventDefault();
            return;
          }
          const next = event.currentTarget.checked;
          if (!isControlled) setUncontrolledChecked(next);
          onCheckedChange?.(next);
        }}
        className="focus-visible:outline-none disabled:cursor-not-allowed"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          margin: 0,
          appearance: 'none',
          WebkitAppearance: 'none',
          background: 'transparent',
          border: 0,
          borderRadius: 'inherit',
          cursor: disabled ? 'not-allowed' : 'pointer',
        }}
        {...props}
      />
      <span
        data-slot="checkbox-indicator"
        aria-hidden="true"
        className="[&>svg]:size-3.5 pointer-events-none grid place-content-center text-current transition-none"
        style={{ pointerEvents: 'none' }}
      >
        {indeterminate ? <MinusIcon /> : isChecked ? <CheckIcon /> : null}
      </span>
    </span>
  );
}

export { Checkbox };
