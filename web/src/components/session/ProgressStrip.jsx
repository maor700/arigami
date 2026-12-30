import { Check, X } from 'lucide-react';

export default function ProgressStrip({ progress }) {
  const steps = progress?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const stateOf = (s) => s.state || 'pending';
  const at = steps.findIndex((s) => stateOf(s) === 'active');
  const done = steps.filter((s) => stateOf(s) === 'done').length;
  const cur = steps[at >= 0 ? at : Math.max(0, done - 1)];
  const BAR = { done: 'bg-ok', active: 'bg-foreground', error: 'bg-destructive', pending: 'bg-border' };
  return (
    <>
    {/* phones: one short line — the step in hand and how far along */}
    <div data-progress-compact="" className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-1 text-xs sm:hidden">
      {at >= 0 && <span className="host-spinner size-3.5 shrink-0" />}
      <span className="min-w-0 truncate font-medium text-foreground">{cur.label || ''}</span>
      <span dir="ltr" className="shrink-0 tabular-nums text-muted-foreground">{at >= 0 ? at + 1 : done}/{steps.length}</span>
      <span aria-hidden="true" className="ms-auto flex shrink-0 items-center gap-1">
        {steps.map((s, i) => <span key={i} className={`h-1 w-4 rounded-full ${BAR[stateOf(s)] || BAR.pending}`} />)}
      </span>
    </div>
    <div className="hidden shrink-0 items-stretch border-b border-border bg-background sm:flex">
      {steps.map((step, i) => {
        const st = step.state || 'pending';
        return (
          <div
            key={i}
            className={`flex min-w-0 flex-1 items-center gap-2 px-4 py-2 ${
              i < steps.length - 1 ? 'border-e border-border' : ''
            } ${st === 'active' ? 'bg-muted/60' : ''}`}
          >
            {st === 'done' ? (
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-ok">
                <Check className="size-3" />
              </span>
            ) : st === 'active' ? (
              <span className="host-spinner size-4 shrink-0" />
            ) : st === 'error' ? (
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-destructive">
                <X className="size-3" />
              </span>
            ) : (
              <span className="size-4 shrink-0 rounded-full border border-dashed border-input" />
            )}
            <span
              className={`truncate text-xs ${
                st === 'pending' ? 'text-muted-foreground' : 'text-foreground'
              } ${st === 'active' ? 'font-medium' : ''}`}
            >
              {step.label || ''}
            </span>
          </div>
        );
      })}
    </div>
    </>
  );
}
