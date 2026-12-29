import { useLayoutEffect, useState } from 'react';
import { XIcon } from 'lucide-react';
import { useToasts, dismissToast } from '../../lib/toast.js';
import { useT } from '../../lib/i18n.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { cn } from '../../lib/utils.js';
import { Button } from './button.jsx';
import { StatusDot } from './badge.jsx';

// The toast stack, driven by lib/toast.js (the app's existing store: toast(),
// toastError(), toastSuccess(), copyWithToast() keep working unchanged — no
// second toast system). Same behaviour as before: bottom-left so it clears the
// voice HUD, aria-live, auto-dismiss in the store, manual dismiss, optional
// action. Look: hairline card, soft shadow, tiny status dot, no coloured chrome.
const DOT = { info: 'idle', success: 'ok', error: 'err' };

export function ToastView({ toast, dismissLabel, onDismiss = dismissToast, className }) {
  return (
    <div
      role="status"
      data-slot="toast"
      data-kind={toast.kind}
      className={cn('flex items-start gap-2.5 rounded-lg bg-popover py-2.5 ps-3 pe-2 text-popover-foreground shadow-pop animate-in fade-in-0 slide-in-from-bottom-2 duration-200', className)}
    >
      <StatusDot status={DOT[toast.kind] || 'idle'} className="mt-1.5" />
      <span className="min-w-0 flex-1 py-px text-sm leading-snug break-words">{toast.message}</span>
      {toast.action && (
        <Button
          variant="link"
          size="sm"
          className="shrink-0 py-0.5 text-xs font-semibold"
          onClick={() => {
            try {
              toast.action.onClick?.();
            } finally {
              onDismiss(toast.id);
            }
          }}
        >
          {toast.action.label}
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" className="shrink-0" aria-label={dismissLabel} title={dismissLabel} onClick={() => onDismiss(toast.id)}>
        <XIcon />
      </Button>
    </div>
  );
}

const BAR = '[data-composer-footer], [data-review-bar], [data-screen-type]';

// On a phone the stack is as wide as the screen, so it sits above the bar with the text field and Send, not on it.
function useAboveBar(count) {
  const wide = useIsDesktop();
  const [bottom, setBottom] = useState(null);
  useLayoutEffect(() => {
    if (wide || !count) return setBottom(null);
    const measure = () => {
      const tops = [...document.querySelectorAll(BAR)].filter((el) => !el.closest('[inert]')).map((el) => el.getBoundingClientRect()).filter((r) => r.height).map((r) => r.top);
      setBottom(tops.length ? Math.round(window.innerHeight - Math.min(...tops)) + 8 : null);
    };
    measure();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', measure);
    return () => vv?.removeEventListener('resize', measure);
  }, [wide, count]);
  return bottom == null ? undefined : { bottom };
}

export function Toaster() {
  const t = useT();
  const toasts = useToasts();
  const place = useAboveBar(toasts.length);
  if (!toasts.length) return null;
  const dismissLabel = t('dialogs.dismiss');
  return (
    <div className="fixed bottom-4 left-4 z-[80] flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col gap-2" style={place} aria-live="polite" aria-atomic="false">
      {toasts.map((x) => (
        <ToastView key={x.id} toast={x} dismissLabel={dismissLabel} />
      ))}
    </div>
  );
}
