import { Check, X } from 'lucide-react';

export default function ProgressStrip({ progress }) {
  const steps = progress?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  return (
    <div className="flex shrink-0 items-stretch border-b border-border bg-background">
      {steps.map((step, i) => {
        const st = step.state || 'pending';
        return (
          <div
            key={i}
            className={`flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 sm:px-4 sm:py-2 ${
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
            {/* on phones only the active step keeps its label — the others are
                just state icons, so five steps never overflow the viewport */}
            <span
              className={`truncate text-xs ${
                st === 'pending' ? 'text-muted-foreground' : 'text-foreground'
              } ${st === 'active' ? 'font-medium' : 'hidden sm:block'}`}
            >
              {step.label || ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}
