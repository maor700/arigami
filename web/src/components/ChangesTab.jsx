import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRightIcon, Maximize2Icon,
  ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, ExpandIcon, ExternalLinkIcon,
  MessageSquareIcon, MoreHorizontalIcon, RotateCwIcon, ScaleIcon, ShrinkIcon, TriangleAlertIcon, WandSparklesIcon, XIcon,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { useBackLayer } from '../lib/backLayer.js';
import { useStore, changesExplanationsOf, ensureChangesExplanations } from '../lib/store.js';
import { explanationsKey } from '../lib/resume.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { confirmDialog } from '../lib/confirm.js';
import { openInEditor } from '../lib/openEditor.js';
import { defaultChangesMode, explanationSwitchOffer, newestExplanation, changesQuery, loadDefaultBase, saveDefaultBase, filterBaseRefs, guideGroups } from '../lib/changesMode.js';
import { usePrefs, setPrefs } from '../lib/prefs.js';
import { Truncate } from './Truncate.jsx';
import { DiffView } from './DiffView.jsx';
import { CommentThread, CommentComposer } from './Comments.jsx';
import { MergePill, MergePanel, useMergeStatus } from './MergeCard.jsx';
import { approveEffect } from '../lib/approval.js';
import {
  Badge, Button, StatusDot, Tip, Textarea,
  Tabs, TabsList, TabsTrigger,
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel,
  Popover, PopoverTrigger, PopoverContent,
  Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem,
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from './ui/index.js';
import { useIsDesktop } from '../lib/useMedia.js';
import { useT, withoutIsolates } from '../lib/i18n.js';
import BidiText from './BidiText.jsx';
import { fmtDateTime } from '../lib/time.js';

// File status letter (M/A/D/??) — the colour is the status, the letter keeps it
// readable without colour.
const STATUS_TEXT = { A: 'text-ok', D: 'text-err', M: 'text-warn' };
function StatusLetter({ status }) {
  const s = String(status || '').trim();
  const code = s === '??' ? '??' : (s[0] || '?').toUpperCase();
  return (
    <span title={s} className={`w-4 shrink-0 text-center font-mono text-2xs font-semibold ${STATUS_TEXT[code] || 'text-muted-foreground'}`}>
      {code}
    </span>
  );
}

const baseName = (p) => String(p || '').split('/').pop();
const dirName = (p) => { const parts = String(p || '').split('/'); parts.pop(); return parts.join('/'); };

// Explanation prose — may be any language; dir comes from the skill ('rtl'/'ltr')
// or, left out, from the text itself (BidiText), line by line.
function ExplainCard({ label, title, body, dir }) {
  const t = useT();
  if (!title && !body) return null;
  return (
    <div className="m-3 rounded-lg border border-border bg-card px-3.5 py-3" data-explain-card="">
      <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <WandSparklesIcon className="size-3.5" aria-hidden="true" />
        <span>{label}</span>
      </div>
      {title && <BidiText text={title} dir={dir} className="text-base leading-snug font-semibold text-foreground" />}
      {body && <BidiText text={body} dir={dir} lines className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-foreground" />}
    </div>
  );
}

const SECTION_LABEL = 'px-3 pt-3 pb-1 text-2xs font-medium text-muted-foreground';

function FileNotes({ path, expl, comments, composer, setComposer, addComment, threadProps }) {
  const t = useT();
  return (
    <>
      {expl?.summary && <ExplainCard label={t('chat.whatChanged')} body={expl.summary} dir={expl.dir} />}
      {(comments.length > 0 || composer) && (
        <div className="m-3 flex flex-col gap-2">
          <CommentThread comments={comments} {...threadProps} />
          {composer && (
            <CommentComposer
              autoFocus
              placeholder={t('chat.commentOnFile')}
              onSubmit={(body) => { addComment({ kind: 'file', path }, body); setComposer(false); }}
              onCancel={() => setComposer(false)}
            />
          )}
        </div>
      )}
    </>
  );
}

// Diffs load as their section nears the viewport, so a long guide does not fetch and highlight every file up front.
function GuideFile({ file, fetchDiff, reloadKey, mode, compact, side, onOpenTab, expl, comments, addComment, threadProps }) {
  const t = useT();
  const ref = useRef(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  const [diff, setDiff] = useState(null);
  const [composer, setComposer] = useState(false);
  const [closed, setClosed] = useState(false);
  const folded = side && closed; // only the header beside the chat has the button that opens it again
  const path = file.path;
  useEffect(() => {
    if (seen || !ref.current) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setSeen(true); }, { rootMargin: '800px 0px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen]);
  useEffect(() => {
    if (!seen) return;
    let stop = false;
    fetchDiff(path).then((d) => { if (!stop) setDiff(d); });
    return () => { stop = true; };
  }, [seen, path, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const size = (
    <span dir="ltr" className="shrink-0 font-mono text-2xs tabular-nums">
      {file.additions != null && <span className="text-ok">+{file.additions}</span>}
      {file.deletions != null && <span className="ms-1 text-err">−{file.deletions}</span>}
    </span>
  );
  return (
    <section ref={ref} data-guide-file={path} className="border-b border-border">
      {side ? (
        // beside the chat: the name folds the file, and the two actions are icons
        <div className="sticky top-0 z-20 flex min-h-9 items-center gap-1 border-b border-border bg-background px-1.5">
          <button type="button" data-file-fold={path} aria-expanded={!folded} title={path} onClick={() => setClosed((v) => !v)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset coarse:min-h-11">
            <ChevronRightIcon className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${folded ? 'rtl:rotate-180' : 'rotate-90'}`} />
            <StatusLetter status={file.status} />
            <span dir="ltr" className="min-w-0 truncate font-mono text-xs"><bdi className="text-foreground">{baseName(path)}</bdi><bdi className="ms-1.5 text-muted-foreground">{dirName(path)}</bdi></span>
            {seen && diff === null && <span className="host-spinner h-3 w-3 shrink-0" />}
          </button>
          {size}
          <Tip label={t('chat.commentOnFileBtn')}>
            <Button variant="ghost" size="icon-sm" aria-label={t('chat.commentOnFileBtn')} onClick={() => { setClosed(false); setComposer((o) => !o); }} className="text-muted-foreground"><MessageSquareIcon className="size-3.5" /></Button>
          </Tip>
          <Tip label={t('side.changes.openFile')}>
            <Button variant="ghost" size="icon-sm" data-file-open-tab={path} aria-label={t('side.changes.openFile')} onClick={() => onOpenTab(path)} className="text-muted-foreground"><Maximize2Icon className="size-3.5" /></Button>
          </Tip>
        </div>
      ) : (
        <div className="sticky top-0 z-20 flex min-h-10 items-center gap-2 border-b border-border bg-background px-3 py-1">
          <StatusLetter status={file.status} />
          <Truncate text={path} className="min-w-0 flex-1 text-start font-mono text-xs text-foreground"><bdi dir="ltr">{path}</bdi></Truncate>
          {seen && diff === null && <span className="host-spinner h-3 w-3 shrink-0" />}
          {size}
          <Button variant="outline" size="sm" onClick={() => setComposer((o) => !o)}>
            <MessageSquareIcon className="size-3.5" /> {compact ? t('chat.commentBtn') : t('chat.commentOnFileBtn')}
          </Button>
        </div>
      )}
      {!folded && (
        <FileNotes
          path={path}
          expl={expl}
          comments={comments.filter((c) => c.target?.kind === 'file')}
          composer={composer}
          setComposer={setComposer}
          addComment={addComment}
          threadProps={threadProps}
        />
      )}
      {folded ? null : diff === null ? <div className="h-24" /> : (
        <DiffView
          diff={diff}
          mode={mode}
          path={path}
          compact={compact}
          comments={comments.filter((c) => c.target?.kind === 'line')}
          onAddComment={(target, body) => addComment({ ...target, path }, body)}
          commentHandlers={threadProps}
        />
      )}
    </section>
  );
}

// A file an earlier feature already shows is only linked here, so every diff renders once.
function GuideFeature({ feature, idx, refs, ownerTitle, onJump, comments, addComment, threadProps }) {
  const t = useT();
  const [composer, setComposer] = useState(false);
  return (
    <section data-guide-feature={String(idx)} className="border-b border-border pb-1">
      <ExplainCard label={t('chat.feature')} title={feature.title} body={feature.summary} dir={feature.dir} />
      {feature.details && (
        <BidiText text={feature.details} dir={feature.dir} lines className="mx-3.5 -mt-1 mb-3 text-sm leading-relaxed whitespace-pre-wrap text-foreground" />
      )}
      {refs.length > 0 && (
        <div className="flex flex-col gap-px px-1.5">
          {refs.map((r) => (
            <button
              key={r.path}
              type="button"
              onClick={() => onJump(r.path)}
              className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start hover:bg-muted coarse:min-h-11"
            >
              <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground rtl:-scale-x-100" />
              <bdi dir="ltr" className="min-w-0 truncate font-mono text-xs text-foreground">{r.path}</bdi>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{t('chat.shownUnderFeature', { title: ownerTitle(r.owner) })}</span>
            </button>
          ))}
        </div>
      )}
      <div className="mx-3 my-2 flex flex-col gap-2">
        <CommentThread comments={comments} {...threadProps} />
        {composer ? (
          <CommentComposer
            autoFocus
            placeholder={t('chat.commentOnFeature')}
            onSubmit={(body) => { addComment({ kind: 'feature', key: feature.title, featureTitle: feature.title }, body); setComposer(false); }}
            onCancel={() => setComposer(false)}
          />
        ) : (
          <Button variant="ghost" size="sm" className="self-start text-muted-foreground" onClick={() => setComposer(true)}>
            <MessageSquareIcon className="size-3.5" /> {t('chat.commentBtn')}
          </Button>
        )}
      </div>
    </section>
  );
}

// Sticky review bar: pending count, optional summary, local/remote target, and
// the verdict actions. `target` defaults from the changes mode (uncommitted→local,
// pr→remote) and follows mode changes until the user overrides it.
// `mergeReady`: the review is approved and the Merge control is showing — Merge
// is then the view's one primary action and Approve steps back to neutral.
// Approve is THE approve action (same as the review card's): one label, its
// effect in the hint, and "Approved" (disabled) once the approval is current.
// The local/remote target only routes comments and change requests.
function ReviewBar({ count, onSubmit, mode, desktop, side, mergeReady, approval }) {
  const t = useT();
  const defaultTarget = mode === 'pr' ? 'remote' : 'local';
  const [summary, setSummary] = useState('');
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false); // mobile: full controls revealed
  const [target, setTarget] = useState(defaultTarget);
  const touched = useRef(false);
  // follow the mode default until the user manually picks a target
  useEffect(() => { if (!touched.current) setTarget(defaultTarget); }, [defaultTarget]);
  const pickTarget = (t) => { touched.current = true; setTarget(t); };
  const submit = (verdict) => { onSubmit(verdict, summary.trim(), target); setSummary(''); setOpen(false); setExpanded(false); };
  const canComment = count > 0 || summary.trim();
  const approved = !!approval?.approved;
  const full = desktop || expanded;
  const pending = t(count === 1 ? 'chat.pendingCommentOne' : 'chat.pendingCommentMany', { n: count });

  const targets = (
    <Tabs value={target} onValueChange={pickTarget}>
      <TabsList variant="segmented">
        {['local', 'remote'].map((tg) => (
          <TabsTrigger key={tg} value={tg}>{tg === 'local' ? t('chat.local') : t('chat.remotePr')}</TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
  const summaryField = (
    <Textarea
      dir="auto"
      rows={2}
      value={summary}
      onChange={(e) => setSummary(e.target.value)}
      placeholder={t('chat.reviewSummaryPlaceholder')}
      className="mb-2 min-h-0 resize-none text-sm"
    />
  );
  const verdicts = (
    <>
      <Button variant="outline" disabled={!canComment} onClick={() => submit('request-changes')}>
        <StatusDot status="err" /> {t('chat.requestChanges')}
      </Button>
      <Button variant="outline" disabled={!canComment} onClick={() => submit('comment')}>
        {t('chat.comment')}
      </Button>
      <Tip label={t(...approveEffect(approval))}>
        {/* span keeps the tooltip reachable while the button is disabled */}
        <span>
          <Button variant={mergeReady || approved ? 'default' : 'primary'} disabled={approved} data-approve={approved ? 'approved' : ''} onClick={() => submit('approve')}>
            <CheckIcon className="size-4" /> {approved ? t('chat.approved') : t('chat.approve')}
          </Button>
        </span>
      </Tip>
    </>
  );

  // Beside the chat: one line, and the verdict opens above the button that asks for it.
  if (side) {
    return (
      <div className="flex shrink-0 items-center gap-2 border-t border-border bg-background px-3 py-1.5" data-review-bar="side">
        <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">{pending}</span>
        <Popover open={expanded} onOpenChange={setExpanded}>
          <PopoverTrigger asChild>
            <Button size="sm" className="ms-auto" data-review-open="">{approved ? t('chat.approved') : t('side.changes.finish')} <ChevronUpIcon className="size-3.5" /></Button>
          </PopoverTrigger>
          <PopoverContent side="top" align="end" className="w-88 max-w-[calc(100vw-1.5rem)]" data-review-pop="">
            {summaryField}
            <div className="mb-3">{targets}</div>
            <div className="flex flex-wrap gap-2">{verdicts}</div>
          </PopoverContent>
        </Popover>
      </div>
    );
  }

  // Mobile, collapsed: a slim one-line bar — pending count + a "Review" button
  // that expands the full controls. Reclaims the footer's vertical space while reading.
  if (!full) {
    return (
      <div className="flex shrink-0 items-center gap-2 border-t border-border bg-background px-3 py-1.5 low:py-0" data-review-bar="collapsed">
        <span className="text-xs text-muted-foreground tabular-nums">{pending}</span>
        <Button size="sm" className="ms-auto" onClick={() => setExpanded(true)}>
          {t('chat.review')} <ChevronUpIcon className="size-3.5" />
        </Button>
      </div>
    );
  }

  return (
    <div className="shrink-0 border-t border-border bg-background px-3 py-2" data-review-bar="full">
      {open && summaryField}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {!desktop && (
          <Tip label={t('chat.collapse')}>
            <Button variant="ghost" size="icon-sm" aria-label={t('chat.collapse')} onClick={() => setExpanded(false)}>
              <ChevronDownIcon className="size-4" />
            </Button>
          </Tip>
        )}
        {/* where the submitted review goes: fix locally, or post to the GitHub PR */}
        <Tip label={t('chat.reviewSentTitle')}>
          <div>{targets}</div>
        </Tip>
        <span className="text-xs text-muted-foreground tabular-nums">{pending}</span>
        <Button variant="link" size="sm" className="h-auto text-xs text-muted-foreground no-underline hover:underline" onClick={() => setOpen((o) => !o)}>
          {open ? t('chat.hideSummary') : t('chat.addSummary')}
        </Button>
        <div className="ms-auto flex flex-wrap items-center gap-2">{verdicts}</div>
      </div>
    </div>
  );
}

// "⋯" overflow. Desktop: the rarely used actions (Open in VS Code — decision D2).
// Phone: the whole header action set (explain / review / diff view / refresh),
// so the narrow header stays clean. VS Code is omitted on a phone. Beside the chat: the same,
// without the two layouts that this place does not have.
function ChangesMenu({ desktop, side, noWorktree, expl, hasReview, explaining, reviewing, mode, setMode, guideAvailable, guide, setGuide, onExplain, onReview, onRefresh, onOpenEditor, opening, loading, filesCount, outdated }) {
  const t = useT();
  return (
    <DropdownMenu>
      <Tip label={t('chat.changesActions')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('chat.changesActions')} className="relative">
            <MoreHorizontalIcon className="size-4" />
            {!desktop && outdated && <StatusDot status="err" className="absolute end-1 top-1" />}
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="min-w-52">
        {!desktop && outdated && (
          <DropdownMenuLabel className="flex items-center gap-1.5 text-err" title={t('chat.analysisOutdatedTitle')}>
            <TriangleAlertIcon className="size-3.5" /> {t('chat.analysisOutdated')}
          </DropdownMenuLabel>
        )}
        {!desktop && !noWorktree && (
          <>
            <DropdownMenuItem disabled={explaining} onSelect={onExplain}>
              <WandSparklesIcon /> {explaining ? t('chat.explainingMenu') : expl ? t('chat.reExplainMenu') : t('chat.explainMenu')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={reviewing} onSelect={onReview}>
              <ScaleIcon /> {reviewing ? t('chat.reviewingMenu') : hasReview ? t('chat.reReviewMenu') : t('chat.autoReviewMenu')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {!desktop && !side && filesCount > 0 && (
          <DropdownMenuItem onSelect={() => setMode(mode === 'split' ? 'inline' : 'split')}>
            <span className="flex-1">{t('chat.diffView')}</span>
            <span className="text-xs text-muted-foreground">{mode === 'split' ? t('chat.split') : t('chat.inline')}</span>
          </DropdownMenuItem>
        )}
        {!desktop && !side && guideAvailable && (
          <DropdownMenuItem onSelect={() => setGuide(!guide)}>
            <span className="flex-1">{t('chat.changesLayout')}</span>
            <span className="text-xs text-muted-foreground">{guide ? t('chat.guide') : t('chat.files')}</span>
          </DropdownMenuItem>
        )}
        {!desktop && (
          <DropdownMenuItem disabled={loading} onSelect={onRefresh}>
            <RotateCwIcon /> {loading ? t('chat.refreshingMenu') : t('chat.refreshCap')}
          </DropdownMenuItem>
        )}
        {(desktop || side) && !noWorktree && onOpenEditor && (
          <DropdownMenuItem disabled={opening} onSelect={onOpenEditor}>
            <ExternalLinkIcon className="rtl:-scale-x-100" /> {opening ? t('chat.opening') : t('chat.openInVsCode')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Searchable branch picker for the comparison base. '' = server default.
function BasePicker({ value, onChange, refs, defaultLabel, title }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const remote = filterBaseRefs(refs.remote, q);
  const local = filterBaseRefs(refs.local, q);
  const showDefault = !q.trim() || defaultLabel.toLowerCase().includes(q.trim().toLowerCase());
  const pick = (v) => { onChange(v); setOpen(false); setQ(''); };
  const Item = ({ v, label }) => (
    <CommandItem value={`${v}|${label || ''}`} onSelect={() => pick(v)} className={v === value ? 'font-medium' : ''}>
      <bdi dir="ltr" className="min-w-0 flex-1 truncate font-mono text-xs">{label || v}</bdi>
      {v === value && <CheckIcon className="size-3.5" />}
    </CommandItem>
  );
  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQ(''); }}>
      <Tip label={title}>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="max-w-48 min-w-0 shrink font-mono text-2xs" data-base-picker="">
            <bdi dir="ltr" className="truncate">{value || defaultLabel}</bdi> <ChevronDownIcon className="size-3.5 opacity-60" />
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="start" className="w-64 p-0">
        <Command shouldFilter={false}>
          <CommandInput value={q} onValueChange={setQ} placeholder={t('chat.baseSearch')} dir="ltr" className="font-mono text-xs" />
          <CommandList className="max-h-64">
            {showDefault && <CommandGroup><Item v="" label={defaultLabel} /></CommandGroup>}
            {remote.length > 0 && <CommandGroup heading={t('chat.remoteBranches')}>{remote.map((r) => <Item key={`r:${r}`} v={r} />)}</CommandGroup>}
            {local.length > 0 && <CommandGroup heading={t('chat.localBranches')}>{local.map((r) => <Item key={`l:${r}`} v={r} />)}</CommandGroup>}
            {!showDefault && !remote.length && !local.length && <CommandEmpty>{t('chat.baseNoMatch')}</CommandEmpty>}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

// Last file list per session+mode, so a Changes tab that mounts again (its
// session fell out of the cockpit's keep-alive pool) paints at once while the
// fresh list loads behind it. Bounded: the oldest entry goes first.
const CHANGES_CACHE = new Map();
const CHANGES_CACHE_MAX = 20;
function rememberChanges(key, data) {
  CHANGES_CACHE.delete(key);
  CHANGES_CACHE.set(key, data);
  if (CHANGES_CACHE.size > CHANGES_CACHE_MAX) CHANGES_CACHE.delete(CHANGES_CACHE.keys().next().value);
}

// [ref setter, true while the element is at least `px` wide] — true until measured
function useWidthAtLeast(px) {
  const [el, setEl] = useState(null);
  const [ok, setOk] = useState(true);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => e && setOk(e.contentRect.width >= px));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, px]);
  return [setEl, ok];
}

// `side`: beside the chat. Every file is in one stream, and nothing leaves the panel. It is the same component as the tab, in
// another layout, so what the reader chose and where they are go along: `onOpenTab` opens the tab at the same file.
export default function ChangesTab({ session, active, side = false, onOpenTab }) {
  const t = useT();
  // the list-beside-diff layout needs room of its own: a narrow tab (a tablet with the rail open) gets the phone layout
  const [setRoot, wide] = useWidthAtLeast(720);
  const desktop = useIsDesktop() && !side && wide;
  const [data, setData] = useState(null); // {worktree,branch,files,error} | null
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(null); // selected file path
  const [featureIdx, setFeatureIdx] = useState(null); // selected feature, or null = file view
  const [diff, setDiff] = useState(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const prefs = usePrefs();
  // split by default only where each side gets a readable column: the diff pane's own width decides, not the window's
  const [setPane, roomy] = useWidthAtLeast(640);
  const mode = side ? 'inline' : prefs.changesDiffLayout || (desktop && roomy ? 'split' : 'inline');
  const setMode = (m) => setPrefs({ changesDiffLayout: m });
  const [fileComposer, setFileComposer] = useState(false);
  const [listOpen, setListOpen] = useState(false); // mobile: file/feature list sheet
  const [fullscreen, setFullscreen] = useState(false); // mobile: file diff as a full-screen overlay
  const reviewAt = session.metadata?.review?.at || '';
  const [commitAskedFor, setCommitAskedFor] = useState(null);
  const commitAsked = commitAskedFor === reviewAt;
  const [changesMode, setChangesMode] = useState(() => defaultChangesMode(session)); // 'work' | 'uncommitted' | 'pr'
  // A review session queued from a PR learns it is one a moment after it starts (its first
  // act is to stamp metadata.pr): follow that ONCE, unless the human already picked a mode.
  const modeTouchedRef = useRef(false);
  const isPrSession = !!(session.metadata?.prNumber || session.metadata?.pr);
  useEffect(() => {
    if (isPrSession && !modeTouchedRef.current) setChangesMode('pr');
  }, [isPrSession]);
  const [refs, setRefs] = useState(null);
  // Comparison base for pr/work: '' = the session's original comparison base.
  const [defaultBase, setDefaultBase] = useState(() => loadDefaultBase(undefined, session.id));
  const [baseSel, setBaseSel] = useState(() => loadDefaultBase(undefined, session.id));
  const [switchOffer, setSwitchOffer] = useState(null); // {mode, generatedAt} | null — an arrived explanation offered, never applied

  // ---- view navigation history (Back / Forward) --------------------------
  // A "view" is a feature write-up or a file diff. We keep a browser-style
  // stack so the user can step back/forward — notably to return to the feature
  // they opened a file from. Plain closures (recreated each render) read the
  // current history/pos, so event handlers and effects always see fresh state.
  const [history, setHistory] = useState([]); // [{kind:'feature',idx}|{kind:'file',path}]
  const [histPos, setHistPos] = useState(-1);
  const sameView = (a, b) =>
    !!a && !!b && a.kind === b.kind && (a.kind === 'feature' ? a.idx === b.idx : a.path === b.path);
  const guideRef = useRef(null);
  const [jump, setJump] = useState(null);
  const applyView = (v) => {
    if (!v) return;
    setJump({ ...v });
    if (v.kind === 'feature') setFeatureIdx(v.idx);
    else { setFeatureIdx(null); setSelected(v.path); }
  };
  // Navigate to a view: push it (truncating any forward history), or replace
  // the current entry (used for implicit seeds so they don't add back/forward).
  const navigate = (v, replace = false) => {
    applyView(v);
    if (!desktop) setListOpen(false); // on mobile, picking from the sheet closes it
    if (sameView(history[histPos], v)) return;
    const base = replace ? history.slice(0, Math.max(histPos, 0)) : history.slice(0, histPos + 1);
    const next = [...base, v];
    setHistory(next);
    setHistPos(next.length - 1);
  };
  const go = (delta) => {
    const np = histPos + delta;
    if (np < 0 || np >= history.length) return;
    setHistPos(np);
    applyView(history[np]);
  };
  const canBack = histPos > 0;
  const canFwd = histPos >= 0 && histPos < history.length - 1;
  const resetHistory = () => { setHistory([]); setHistPos(-1); };

  // Explanations are stored per-mode on the server (changesExplanations:
  // { uncommitted, pr }). Show the one for the mode currently being viewed.
  // RESUME: list payloads carry only their stamps (changesExplained); this
  // session's are fetched on demand and re-fetched when a stamp moves.
  useStore(); // re-render when the fetched explanations land
  const explLoaded = changesExplanationsOf(session); // null = still loading
  const explanations = explLoaded || {};
  const explKey = explanationsKey(session);
  useEffect(() => { ensureChangesExplanations(session); }, [session.id, explKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const expl = explanations[changesMode] || null;
  const explMatches = !!expl; // expl is, by construction, for the current mode
  const features = Array.isArray(expl?.features) ? expl.features : [];
  const hasReview = (session.review?.comments || []).length > 0;
  const fileExpl = (path) => (expl ? (expl.files || []).find((f) => f.path === path) : null);

  // When a fresh explanation ARRIVES (an explain run just finished) for a mode
  // OTHER than the one being viewed, OFFER to switch — never apply it
  // ourselves. The tab must not jump out from under someone mid-read; only an
  // explicit click on the offer changes the view. We baseline on mount so
  // simply opening the tab never raises an offer — only new writes do.
  const lastExpl = useRef(undefined);
  const changesModeRef = useRef(changesMode);
  changesModeRef.current = changesMode;
  useEffect(() => {
    if (explLoaded === null) return; // not loaded yet — arriving is not "new"
    const offer = explanationSwitchOffer(explanations, changesModeRef.current, lastExpl.current);
    lastExpl.current = newestExplanation(explanations)?.generatedAt || null;
    if (offer) setSwitchOffer(offer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [explLoaded === null, explanations.work?.generatedAt, explanations.uncommitted?.generatedAt, explanations.pr?.generatedAt]);
  // A manual mode switch (by the user, or by accepting the offer) makes any
  // pending offer for that mode moot.
  useEffect(() => { if (switchOffer?.mode === changesMode) setSwitchOffer(null); }, [changesMode, switchOffer]);
  const acceptSwitchOffer = () => {
    if (!switchOffer) return;
    modeTouchedRef.current = true;
    setChangesMode(switchOffer.mode);
    setFeatureIdx(null);
    setSwitchOffer(null);
  };

  // available refs for the base picker
  useEffect(() => {
    if (!active) return;
    api.get(`/sessions/${session.id}/changes/refs${baseSel ? `?base=${encodeURIComponent(baseSel)}` : ''}`).then(setRefs).catch(() => setRefs(null));
  }, [active, session.id, baseSel, session.metadata?.base, session.metadata?.prBase, session.metadata?.worktree]);

  // What Approve does here, whether it is already approved, and whether the
  // viewer can merge — one host answer (merge/status), re-read when the review
  // stamp, the merge, or the pending review card changes.
  const { st: reviewStatus, refresh: refreshReviewStatus } = useMergeStatus(
    session.id,
    active,
    `${session.metadata?.review?.at || ''}|${session.metadata?.merged?.sha || ''}|${session.action?.id || ''}|${session.metadata?.pr || ''}`
  );
  const approvalInfo = reviewStatus && !reviewStatus.error
    ? { approved: !!reviewStatus.approved, mode: reviewStatus.mode, pr: reviewStatus.pr?.number, branch: reviewStatus.branch, base: reviewStatus.base }
    : null;

  // review comments (live via session-updated)
  const comments = session.review?.comments || [];
  const R = `/sessions/${session.id}/review`;
  const addComment = (target, body) => api.post(`${R}/comment`, { target, body }).catch(() => {});
  const delComment = (cid) => api.del(`${R}/comment/${cid}`).catch(() => {});
  const resolveComment = (cid, resolved) => api.patch(`${R}/comment/${cid}`, { resolved }).catch(() => {});
  const editComment = (cid, body) => api.patch(`${R}/comment/${cid}`, { body }).catch(() => {});
  const acceptSuggestion = (cid) => api.patch(`${R}/comment/${cid}`, { accept: true }).catch(() => {});
  const replyComment = (cid, body) => api.post(`${R}/comment/${cid}/reply`, { body }).catch(() => {});
  const editReply = (cid, rid, body) => api.patch(`${R}/comment/${cid}/reply/${rid}`, { body }).catch(() => {});
  const delReply = (cid, rid) => api.del(`${R}/comment/${cid}/reply/${rid}`).catch(() => {});
  // verdict carries the local|remote target (where the submitted review goes).
  // Confirm the outcome — for a remote PR verdict this posts to GitHub, so a
  // silent no-op vs. a real post must be distinguishable.
  const submitReview = (verdict, summary, target) =>
    api
      .post(`${R}/submit`, { verdict, summary, target })
      .then((r) => {
        if (verdict !== 'approve') toastSuccess(target === 'remote' ? t('chat.reviewPosted') : t('chat.reviewSubmitted'));
        else if (r?.already) toastSuccess(t('chat.alreadyApproved'));
        else toastSuccess(r?.mode === 'pr-review' ? t('chat.approvedPostingToast', { n: r.pr }) : t('chat.approvedToast'));
        refreshReviewStatus();
      })
      .catch((e) => toastError(t('chat.couldntSubmitReview', { err: String(e?.message || e).replace(/^HTTP \d+ — /, '') })));
  // Shared comment-thread handlers (edit/reply/resolve/delete + suggestion accept/reject).
  const threadProps = {
    onDelete: delComment,
    onResolve: resolveComment,
    onEdit: editComment,
    onReply: replyComment,
    onAccept: acceptSuggestion,
    onReject: delComment, // reject a suggestion = discard it
    onEditReply: editReply,
    onDeleteReply: delReply,
  };

  // Read-only AI runs: explain the changes / auto-review them. These are
  // independent headless one-shots that take ~30–60s. The server tracks the
  // live run state on the session (changesExplaining / autoReviewing = the mode
  // being processed, or null) and broadcasts it, so we show a real spinner the
  // whole time instead of a fake timed flash. We also optimistically set it on
  // click so the button reacts instantly before the first broadcast lands.
  const [pending, setPending] = useState({ explain: false, review: false });
  const explaining = !!session.changesExplaining || pending.explain;
  const reviewing = !!session.autoReviewing || pending.review;
  // Clear the optimistic flag once the server's own run-state takes over (or the
  // run finished and cleared it).
  useEffect(() => { if (session.changesExplaining !== undefined) setPending((p) => (p.explain ? { ...p, explain: false } : p)); }, [session.changesExplaining]);
  useEffect(() => { if (session.autoReviewing !== undefined) setPending((p) => (p.review ? { ...p, review: false } : p)); }, [session.autoReviewing]);
  const runExplain = () => {
    if (explaining) return;
    setPending((p) => ({ ...p, explain: true }));
    api.post(`/sessions/${session.id}/changes/explain`, { mode: changesMode })
      .catch(() => setPending((p) => ({ ...p, explain: false })));
  };
  const runReview = () => {
    if (reviewing) return;
    setPending((p) => ({ ...p, review: true }));
    api.post(`/sessions/${session.id}/review/auto`, { mode: changesMode })
      .catch(() => setPending((p) => ({ ...p, review: false })));
  };
  // Open the session's worktree in the local desktop editor (VS Code).
  const [opening, setOpening] = useState(false);
  const hasEditor = useStore().config?.editor !== false;
  const openEditor = async () => {
    setOpening(true);
    const confirm = (dir) => confirmDialog({
      title: t('chat.editorWrittenTitle'), body: t('chat.editorWrittenBody', { dir }),
      confirmLabel: t('chat.editorWrittenOpen'), cancelLabel: t('chat.cancel'), danger: true,
    });
    try {
      const r = await openInEditor({ post: api.post, confirm, sessionId: session.id });
      if (r.told) toastError(t('chat.editorWrittenOwnerOnly'));
      else if (r.error) toastError(t('chat.couldntOpenEditor', { err: r.error }));
    } catch (e) {
      toastError(t('chat.couldntOpenEditor', { err: e?.message || e }));
    } finally {
      setTimeout(() => setOpening(false), 1200);
    }
  };

  // Always explicit — the server's default-mode guess (session has a
  // worktree+base → 'work') only applies when `mode` is omitted entirely, and
  // the client's own default (defaultChangesMode) must be what's actually shown.
  const modeQ = changesQuery(changesMode, baseSel);

  const load = useCallback(async () => {
    const key = `${session.id}?${modeQ}`;
    const cached = CHANGES_CACHE.get(key);
    if (cached) setData((cur) => cur || cached);
    setLoading(true);
    setFailed(false);
    try {
      const res = await api.get(`/sessions/${session.id}/changes${modeQ ? `?${modeQ}` : ''}`);
      setData(res || {});
      if (res && !res.error) rememberChanges(key, res);
    } catch {
      setFailed(true);
    }
    setLoading(false);
  }, [session.id, modeQ, session.metadata?.base, session.metadata?.prBase, session.metadata?.worktree]);

  useEffect(() => { if (active) load(); }, [active, load]);
  // P3-3: codex app-server's turn/diff/updated — reload while the tab is open.
  const turnDiffAt = session.claude?.turnDiff?.at;
  useEffect(() => { if (active && turnDiffAt) load(); }, [turnDiffAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const files = Array.isArray(data?.files) ? data.files : [];
  const guideAvailable = features.length > 0;
  const guide = side || (guideAvailable && prefs.changesView === 'guide');
  const setGuide = (on) => setPrefs({ changesView: on ? 'guide' : 'files' });
  const { groups: guideFeatures, rest: guideRest } = guideGroups(features, files);

  useEffect(() => {
    if (!files.length) { setSelected(null); return; }
    if (!selected || !files.some((f) => f.path === selected)) setSelected(files[0].path);
  }, [files, selected]);

  // Seed the history root once we have an initial file in view (and after a
  // mode switch clears it). Implicit, so it doesn't count as a user navigation.
  useEffect(() => {
    if (history.length === 0 && featureIdx === null && selected) {
      setHistory([{ kind: 'file', path: selected }]);
      setHistPos(0);
    }
  }, [selected, featureIdx, history.length]);

  // Alt+←/→ walk the navigation history while the tab is active.
  useEffect(() => {
    if (!active) return;
    const onKey = (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return;
      const el = e.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, history, histPos]);

  useEffect(() => { setFileComposer(false); }, [selected]);

  // Fullscreen is a mobile, file-view-only affordance — leave it when those
  // conditions no longer hold (desktop, a feature view, or nothing selected).
  useEffect(() => {
    if (desktop || featureIdx !== null || !selected || guide) setFullscreen(false);
  }, [desktop, featureIdx, selected, guide]);

  const fetchDiff = (path) =>
    api
      .get(`/sessions/${session.id}/changes/diff?path=${encodeURIComponent(path)}${modeQ ? `&${modeQ}` : ''}`)
      .then((res) => (res?.error ? `(${res.error})` : res?.diff ?? ''))
      .catch(() => '(failed to load diff)');
  useEffect(() => {
    if (!selected || guide) { setDiff(null); return; }
    let stop = false;
    setDiffLoading(true);
    fetchDiff(selected)
      .then((d) => { if (!stop) setDiff(d); })
      .finally(() => { if (!stop) setDiffLoading(false); });
    return () => { stop = true; };
  }, [selected, session.id, data, modeQ, guide]); // eslint-disable-line react-hooks/exhaustive-deps

  const holding = useRef(false); // the stream is being scrolled for the reader, not by them
  // Back/forward and list picks scroll the guide to the file or feature they name.
  useEffect(() => {
    const box = guideRef.current;
    if (!jump || !box) return;
    const attr = jump.kind === 'feature' ? 'data-guide-feature' : 'data-guide-file';
    const want = jump.kind === 'feature' ? String(jump.idx) : jump.path;
    const el = [...box.querySelectorAll(`[${attr}]`)].find((x) => x.getAttribute(attr) === want);
    if (!el) return;
    const hold = () => el.scrollIntoView({ block: 'start' });
    hold();
    if (typeof ResizeObserver === 'undefined') return;
    // The diffs above it are still loading and push it down, so it is held until they settle or the reader moves.
    holding.current = true;
    const ro = new ResizeObserver(hold);
    for (const x of box.querySelectorAll('[data-guide-file]')) ro.observe(x);
    const moves = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
    const stop = () => { holding.current = false; ro.disconnect(); clearTimeout(timer); for (const m of moves) box.removeEventListener(m, stop); };
    const timer = setTimeout(stop, 2000);
    for (const m of moves) box.addEventListener(m, stop, { passive: true });
    return stop;
  }, [jump]);

  // Where the reader is in the stream is the file that is picked, so the other layout opens there.
  const onStream = (e) => {
    if (holding.current) return;
    const top = e.currentTarget.getBoundingClientRect().top + 1;
    const at = [...e.currentTarget.querySelectorAll('[data-guide-feature],[data-guide-file]')].find((x) => x.getBoundingClientRect().bottom > top)?.dataset;
    if (!at) return;
    if (at.guideFile) { setFeatureIdx(null); setSelected(at.guideFile); } else setFeatureIdx(Number(at.guideFeature));
  };
  const wasSide = useRef(side);
  useEffect(() => {
    if (wasSide.current === side) return;
    wasSide.current = side;
    if (selected) setJump(featureIdx !== null ? { kind: 'feature', idx: featureIdx } : { kind: 'file', path: selected });
  }, [side]); // eslint-disable-line react-hooks/exhaustive-deps
  const openTabAt = (path) => { setFeatureIdx(null); setSelected(path); onOpenTab(); };

  const noWorktree = failed || data?.error || (!loading && !data?.worktree && files.length === 0);
  const noRepo = !loading && data?.emptyReason === 'no-repo';

  const lineComments = comments.filter((c) => c.target?.kind === 'line' && c.target?.path === selected);
  const fileComments = comments.filter((c) => c.target?.kind === 'file' && c.target?.path === selected);
  const curFeature = featureIdx !== null ? features[featureIdx] : null;
  const featureComments = comments.filter(
    (c) => c.target?.kind === 'feature' && c.target?.key === curFeature?.title
  );
  const commentCountFor = (path) => comments.filter((c) => c.target?.path === path).length;

  // Breadcrumb: if we arrived at this file directly from a feature, offer a way
  // back to it. Prev/next step through the changed-file list in rail order.
  const prevView = histPos > 0 ? history[histPos - 1] : null;
  const fromFeature = !curFeature && prevView?.kind === 'feature' ? features[prevView.idx] : null;
  const fileIdx = files.findIndex((f) => f.path === selected);
  const prevFile = fileIdx > 0 ? files[fileIdx - 1] : null;
  const nextFile = fileIdx >= 0 && fileIdx < files.length - 1 ? files[fileIdx + 1] : null;
  // Mobile file-view fullscreen: lift the detail column into a fixed overlay
  // that covers the app chrome so the diff gets the whole screen.
  const fileOpen = !curFeature && !!selected && !guide;
  const fsActive = fullscreen && !desktop && fileOpen;
  useBackLayer(fsActive && active, () => setFullscreen(false));

  // Modes: Work (this session's base..HEAD + working tree), Uncommitted (HEAD),
  // or PR (merge-base comparison). Work only exists for a host-managed child
  // worktree (F7: metadata.base + metadata.worktree) — a plain session never
  // sees the button, so its tab behaves exactly as before this mode existed.
  const refData = refs && !refs.error ? refs : null;
  const prAvailable = refData?.available === true;
  const workAvailable = !!(session.metadata?.base && session.metadata?.worktree);

  // The explanation stores the diff "identity" (a signature of the changes) it
  // was generated from. If the worktree has changed since, the explanation (and
  // any auto-review comments) describe a stale diff → show an "outdated" badge.
  const outdated = !!(expl && expl.identity && data?.identity && expl.identity !== data.identity);

  // Empty-state text: distinguishes a real failure (error, from `data.error`)
  // from a clean tree, from a branch with no commits at all yet, and names the
  // base it compared against so "no changes" doesn't read as "nothing to see".
  const baseLabel = data?.baseRef || data?.defaultBranch || null;
  const emptyStateText = () => {
    switch (data?.emptyReason) {
      case 'no-worktree': return t('chat.noWorktreeChanges');
      case 'no-repo': return t('chat.notAGitRepo');
      case 'unborn': return t('chat.nothingCommittedYet');
      case 'clean': return baseLabel ? t('chat.noChangesSince', { base: baseLabel }) : t('chat.noWorktreeChanges');
      default: return data?.error ? String(data.error) : t('chat.noWorktreeChanges');
    }
  };

  // totals + duplicate base names (shown with their folder so two `index.js` stay apart)
  const totalAdd = files.reduce((n, f) => n + (f.additions || 0), 0);
  const totalDel = files.reduce((n, f) => n + (f.deletions || 0), 0);
  const nameCount = new Map();
  for (const f of files) nameCount.set(baseName(f.path), (nameCount.get(baseName(f.path)) || 0) + 1);

  const modeLabel = (m) => (m === 'work' ? t('chat.work') : m === 'uncommitted' ? t('chat.uncommitted') : 'PR');
  const switchMode = (m) => { modeTouchedRef.current = true; setChangesMode(m); setFeatureIdx(null); setSelected(null); resetHistory(); };
  const modeTip = (m) => (m === 'pr' && !prAvailable ? t('chat.prNotAvailable') : m === 'work' ? t('chat.compareWork') : m === 'uncommitted' ? t('chat.compareHead') : t('chat.compareMain'));

  // `n`: the guide counts only the feature's files that are in this diff, the ones it can show.
  const featureRow = (ft, i, n = (ft.files || []).length) => (
    <button
      key={`ft:${i}`}
      type="button"
      onClick={() => navigate({ kind: 'feature', idx: i })}
      className={`flex min-h-9 w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-start hover:bg-muted coarse:min-h-11 ${featureIdx === i ? 'row-selected' : ''}`}
    >
      <WandSparklesIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <BidiText as="span" text={ft.title} dir={ft.dir} className="block text-sm leading-snug font-medium text-foreground" />
        <span className="text-xs text-muted-foreground tabular-nums">{t('chat.filesCount', { n })}</span>
      </span>
    </button>
  );
  const fileRow = (f, i, nested = false) => {
    const cc = commentCountFor(f.path);
    const dup = nameCount.get(baseName(f.path)) > 1;
    return (
      <button
        key={f.path ?? i}
        type="button"
        onClick={() => navigate({ kind: 'file', path: f.path })}
        title={f.path}
        data-file-row={f.path}
        className={`flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-muted coarse:min-h-11${nested ? ' ps-7' : ''} ${featureIdx === null && f.path === selected ? 'row-selected' : ''}`}
      >
        <StatusLetter status={f.status} />
        {f.staged && <StatusDot status="ok" title={t('chat.staged')} />}
        <span dir="ltr" className="min-w-0 flex-1 truncate text-start">
          <bdi className="font-mono text-xs text-foreground">{baseName(f.path)}</bdi>
          {dup && <bdi className="ms-1.5 font-mono text-2xs text-muted-foreground">{dirName(f.path)}</bdi>}
        </span>
        {changesMode === 'work' && (f.committed || f.uncommitted) && (
          <span className="flex shrink-0 gap-0.5">
            {f.committed && <span title={t('chat.committedMarker')} className="rounded-sm bg-muted px-1 text-2xs leading-4 text-muted-foreground">C</span>}
            {f.uncommitted && <span title={t('chat.uncommittedMarker')} className="flex items-center gap-1 rounded-sm bg-muted px-1 text-2xs leading-4 text-muted-foreground"><StatusDot status="warn" className="size-1" />U</span>}
          </span>
        )}
        {cc > 0 && <span title={t('chat.commentsCount', { n: cc })} className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground tabular-nums"><MessageSquareIcon className="size-3" />{cc}</span>}
        {fileExpl(f.path) && <span title={t('chat.hasExplanation')} className="shrink-0 text-muted-foreground"><WandSparklesIcon className="size-3" /></span>}
        <span dir="ltr" className="shrink-0 font-mono text-2xs tabular-nums">
          {f.additions != null && <span className="text-ok">+{f.additions}</span>}
          {f.deletions != null && <span className="ms-1 text-err">−{f.deletions}</span>}
        </span>
      </button>
    );
  };

  const guideFile = (f) => (
    <GuideFile
      key={f.path}
      file={f}
      fetchDiff={fetchDiff}
      reloadKey={data}
      mode={mode}
      compact={!desktop}
      side={side}
      onOpenTab={openTabAt}
      expl={fileExpl(f.path)}
      comments={comments.filter((c) => c.target?.path === f.path)}
      addComment={addComment}
      threadProps={threadProps}
    />
  );

  // Features + files — a persistent left rail on desktop, a bottom sheet on a phone.
  const lists = guide && features.length > 0 ? (
    <div data-changes-lists="guide">
      <div className={SECTION_LABEL}>{t('chat.features')} · {features.length}</div>
      <div className="flex flex-col gap-px px-1.5 pb-3">
        {guideFeatures.map((g) => [featureRow(g.feature, g.idx, g.files.length + g.refs.length), ...g.files.map((f, i) => fileRow(f, i, true))])}
      </div>
      {guideRest.length > 0 && (
        <>
          <div className={SECTION_LABEL}>{t('chat.otherFiles')} · {guideRest.length}</div>
          <div className="flex flex-col gap-px px-1.5 pb-3">{guideRest.map((f, i) => fileRow(f, i))}</div>
        </>
      )}
    </div>
  ) : (
    <div data-changes-lists="">
      {features.length > 0 && (
        <>
          <div className={SECTION_LABEL}>{t('chat.features')} · {features.length}</div>
          <div className="flex flex-col gap-px px-1.5">
            {features.map((ft, i) => featureRow(ft, i))}
          </div>
        </>
      )}
      <div className={SECTION_LABEL}>{t('chat.files')} · {files.length}</div>
      <div className="flex flex-col gap-px px-1.5 pb-3">
        {files.map((f, i) => fileRow(f, i))}
      </div>
    </div>
  );

  // the Merge strip shows only when this viewer can actually merge (or, once
  // approved, as a passive line saying why not)
  const mergeReady = !!reviewStatus?.offer?.show && !session.metadata?.merged;
  const mergeStrip = session.metadata?.review?.state === 'approved' && !session.metadata?.merged && !!(reviewStatus?.offer?.show || reviewStatus?.offer?.reason);
  const md = session.metadata || {};
  const uncommitted = changesMode === 'uncommitted' ? files.length : files.filter((f) => f.uncommitted).length;
  const commitStep = !!approvalInfo?.approved && approvalInfo.mode === 'local' && !md.branch && uncommitted > 0;
  const askCommit = () => api.post(`/sessions/${session.id}/message`, { text: withoutIsolates(t('chat.commitPrompt')) })
    .then(() => { setCommitAskedFor(reviewAt); toastSuccess(t('chat.commitAsked')); })
    .catch((e) => toastError(String(e?.message || e).replace(/^HTTP \d+ — /, '')));
  const pillShown = !!(md.merged || ((md.review?.state === 'approved' || md.review?.state === 'changes-requested') && md.branch));
  const hasMeta = desktop ? !!(data?.branch || files.length > 0 || expl || outdated || pillShown) : !!(outdated || pillShown);

  const basePicker = (changesMode === 'work' || changesMode === 'pr') && refs && (
    <span className={`flex items-center gap-1.5 text-xs text-muted-foreground ${side ? 'min-w-0' : 'shrink-0'}`}>
      {!side && t('chat.compareAgainst')}
      <BasePicker
        value={baseSel}
        onChange={setBaseSel}
        refs={refs}
        defaultLabel={side ? refs.defaultRef || data?.baseRef || '…' : t('chat.baseDefault', { base: refs.defaultRef || data?.baseRef || '…' })}
        title={t('chat.comparedAgainstTitle', { base: data?.baseRef || '' })}
      />
      {baseSel !== defaultBase && (
        <Tip label={t('chat.setBaseDefaultTitle')}>
          <Button variant="ghost" size="xs" onClick={() => { saveDefaultBase(baseSel, undefined, session.id); setDefaultBase(baseSel); }}>
            {t('chat.setBaseDefault')}
          </Button>
        </Tip>
      )}
    </span>
  );

  return (
    <div ref={setRoot} className="@container/changes flex min-h-0 flex-1 flex-col bg-background" data-changes-tab={side ? 'side' : ''}>
      <div className={`flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-background ${side ? 'px-2 py-1.5 @min-[28rem]/changes:flex-nowrap' : 'px-3 py-2 low:py-0.5'}`}>
        {!side && <h2 className="me-1 text-base font-semibold text-foreground">{t('chat.changes')}</h2>}
        {!side && !noWorktree && history.length > 1 && (
          <span className="flex items-center" title={t('chat.navViewedFiles')}>
            <Tip label={t('chat.back')} shortcut="Alt ←">
              <Button variant="ghost" size="icon-sm" aria-label={t('chat.back')} onClick={() => go(-1)} disabled={!canBack}>
                <ArrowLeftIcon className="size-4 rtl:-scale-x-100" />
              </Button>
            </Tip>
            <Tip label={t('chat.forward')} shortcut="Alt →">
              <Button variant="ghost" size="icon-sm" aria-label={t('chat.forward')} onClick={() => go(1)} disabled={!canFwd}>
                <ArrowRightIcon className="size-4 rtl:-scale-x-100" />
              </Button>
            </Tip>
          </span>
        )}
        {!noRepo && (
          <Tabs value={changesMode} onValueChange={switchMode} data-changes-modes="">
            <TabsList variant="segmented">
              {(workAvailable ? ['work', 'uncommitted', 'pr'] : ['uncommitted', 'pr']).map((m) => (
                <Tip key={m} label={modeTip(m)}>
                  <span className="inline-flex">
                    <TabsTrigger value={m} disabled={m === 'pr' && !prAvailable}>{modeLabel(m)}</TabsTrigger>
                  </span>
                </Tip>
              ))}
            </TabsList>
          </Tabs>
        )}
        {!side && basePicker}
        {side && (
          // a narrow side has no room for it all in one line: what to compare against goes under the modes
          <div className="order-last flex min-w-0 basis-full items-center gap-2 @min-[28rem]/changes:order-none @min-[28rem]/changes:flex-1 @min-[28rem]/changes:basis-0">
            {basePicker}
            {files.length > 0 && (
              <Popover open={listOpen} onOpenChange={setListOpen}>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="sm" data-files-jump="" className="shrink-0 tabular-nums">
                    {t('chat.filesCount', { n: files.length })}
                    <span dir="ltr" className="font-mono text-2xs"><span className="text-ok">+{totalAdd}</span> <span className="text-err">−{totalDel}</span></span>
                    <ChevronDownIcon className="size-3.5 opacity-60" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="thin-scroll max-h-80 w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto p-0" data-files-pop="">{lists}</PopoverContent>
              </Popover>
            )}
          </div>
        )}
        <div className="ms-auto flex items-center gap-1.5">
          {/* B14: not a git repo → nothing to explain/review/refresh or to switch between */}
          {noRepo ? null : desktop ? (
            <>
              {!noWorktree && (
                <>
                  <Tip label={t('chat.explainTitle')}>
                    <Button variant="outline" size="sm" onClick={runExplain} disabled={explaining} data-action="explain">
                      {explaining ? <><span className="host-spinner h-3 w-3" /> {t('chat.explaining')}</> : <><WandSparklesIcon className="size-3.5" /> {expl ? t('chat.reExplainMenu') : t('chat.explainMenu')}{outdated && <StatusDot status="err" />}</>}
                    </Button>
                  </Tip>
                  <Tip label={t('chat.reviewTitle')}>
                    <Button variant="outline" size="sm" onClick={runReview} disabled={reviewing} data-action="auto-review">
                      {reviewing ? <><span className="host-spinner h-3 w-3" /> {t('chat.reviewing')}</> : <><ScaleIcon className="size-3.5" /> {hasReview ? t('chat.reReviewMenu') : t('chat.autoReviewMenu')}{outdated && <StatusDot status="err" />}</>}
                    </Button>
                  </Tip>
                </>
              )}
              {files.length > 0 && guideAvailable && (
                <Tip label={t('chat.changesLayoutTitle')}>
                  <div>
                    <Tabs value={guide ? 'guide' : 'files'} onValueChange={(v) => setGuide(v === 'guide')} data-changes-view="">
                      <TabsList variant="segmented">
                        <TabsTrigger value="guide">{t('chat.guide')}</TabsTrigger>
                        <TabsTrigger value="files">{t('chat.files')}</TabsTrigger>
                      </TabsList>
                    </Tabs>
                  </div>
                </Tip>
              )}
              {files.length > 0 && (
                <Tabs value={mode} onValueChange={setMode} data-diff-layout="">
                  <TabsList variant="segmented">
                    {['split', 'inline'].map((m) => (
                      <TabsTrigger key={m} value={m}>{m === 'split' ? t('chat.split') : t('chat.inline')}</TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )}
              <Tip label={t('chat.refreshTitle')}>
                <Button variant="ghost" size="icon-sm" aria-label={t('chat.refresh')} onClick={load} disabled={loading} data-action="refresh">
                  <RotateCwIcon className={`size-4 ${loading ? 'animate-spin' : ''}`} />
                </Button>
              </Tip>
              {/* QA round 1: the editor action is a visible button again (it was behind "⋯"
                  next to its visible neighbours); the desktop "⋯" menu held nothing else */}
              {!noWorktree && hasEditor && (
                <Tip label={t('chat.openInVsCode')}>
                  <Button variant="outline" size="sm" onClick={openEditor} disabled={opening} data-action="open-editor">
                    <ExternalLinkIcon className="size-3.5 rtl:-scale-x-100" /> {opening ? t('chat.opening') : t('chat.openInVsCodeShort')}
                  </Button>
                </Tip>
              )}
            </>
          ) : (
            <ChangesMenu
              side={side}
              onOpenEditor={hasEditor ? openEditor : null}
              opening={opening}
              noWorktree={noWorktree}
              expl={expl}
              hasReview={hasReview}
              explaining={explaining}
              reviewing={reviewing}
              mode={mode}
              setMode={setMode}
              guideAvailable={guideAvailable && files.length > 0}
              guide={guide}
              setGuide={setGuide}
              onExplain={runExplain}
              onReview={runReview}
              onRefresh={load}
              loading={loading}
              filesCount={files.length}
              outdated={outdated}
            />
          )}
        </div>
      </div>

      {/* context line — branch, size, review state: facts, not actions. On a
          phone only the merge state and the outdated warning stay. */}
      {hasMeta && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-xs text-muted-foreground" data-changes-meta="">
          {desktop && data?.branch && <Badge mono title={data.branch}><bdi dir="ltr" className="max-w-48 truncate">{data.branch}</bdi></Badge>}
          <MergePill session={session} compact={!desktop} />
          {desktop && files.length > 0 && (
            <span className="tabular-nums">
              {t('chat.filesCount', { n: files.length })}
              <span dir="ltr" className="ms-2 font-mono text-2xs"><span className="text-ok">+{totalAdd}</span> <span className="text-err">−{totalDel}</span></span>
            </span>
          )}
          {desktop && expl && (
            <Badge title={(expl.language ? t('chat.explainedInLang', { lang: expl.language }) : t('chat.explained')) + (expl.generatedAt ? ' · ' + fmtDateTime(expl.generatedAt) : '')}>
              <WandSparklesIcon /> {t('chat.explained')}{expl.language ? ` · ${expl.language}` : ''}
            </Badge>
          )}
          {outdated && (
            <Badge status="err" title={t('chat.outdatedTitle')}><TriangleAlertIcon /> {t('chat.outdated')}</Badge>
          )}
        </div>
      )}

      {/* A new explanation arrived for a mode we're not viewing — OFFER the
          switch, never apply it: the tab must not jump under the user. */}
      {switchOffer && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-sm text-foreground" data-switch-offer="">
          <WandSparklesIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">{t('chat.explanationReadyFor', { mode: modeLabel(switchOffer.mode) })}</span>
          <Button variant="outline" size="sm" onClick={acceptSwitchOffer}>{t('chat.showIt')}</Button>
          <Tip label={t('chat.dismiss')}>
            <Button variant="ghost" size="icon-sm" aria-label={t('chat.dismiss')} onClick={() => setSwitchOffer(null)}><XIcon className="size-4" /></Button>
          </Tip>
        </div>
      )}
      {/* F7: approved → the Merge control lives with the diff it approves */}
      {mergeStrip && (
        <div className="shrink-0 border-b border-border bg-card/60 px-3 py-1" data-merge-strip="">
          <MergePanel session={session} dense status={reviewStatus} onRefresh={refreshReviewStatus} />
        </div>
      )}
      {commitStep && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card/60 px-3 py-1.5 text-sm text-foreground" data-commit-step="">
          <span className="min-w-0 flex-1 basis-52">{t('chat.commitStep')}</span>
          <Button variant="outline" size="sm" disabled={commitAsked} onClick={askCommit}>{commitAsked ? t('chat.commitAsked') : t('chat.commitAsk')}</Button>
        </div>
      )}
      {noWorktree ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
          {emptyStateText()}
        </div>
      ) : loading && files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <span className="host-spinner h-3.5 w-3.5" /> {t('chat.readingWorktree')}
        </div>
      ) : (
        <>
          <div className={`flex min-h-0 flex-1 ${desktop ? '' : 'flex-col'}`}>
            {/* Phone: one bar that opens the file/feature list as a bottom sheet, so
                the diff gets the full height and day-to-day movement uses the
                back/forward + prev/next controls. Desktop keeps the left rail. */}
            {!desktop && !side && (
              <>
                <button
                  type="button"
                  onClick={() => setListOpen(true)}
                  className={`flex min-h-11 shrink-0 cursor-pointer items-center gap-2 border-b border-border bg-background px-3 text-start text-sm ${fileOpen ? 'hidden' : ''}`}
                  data-files-toggle=""
                >
                  <span className="font-medium text-foreground tabular-nums">{t('chat.files')} · {files.length}</span>
                  {features.length > 0 && <span className="text-muted-foreground">· {t('chat.featuresCount', { n: features.length })}</span>}
                  <span dir="auto" className="ms-auto min-w-0 truncate text-muted-foreground">
                    {curFeature ? curFeature.title : selected ? baseName(selected) : ''}
                  </span>
                  <ChevronUpIcon className="size-4 shrink-0 text-muted-foreground" />
                </button>
                <Sheet open={listOpen} onOpenChange={setListOpen}>
                  <SheetContent side="bottom" className="gap-0 p-0" data-files-sheet="">
                    <SheetHeader className="px-4 pt-1 pb-2">
                      <SheetTitle>{t('chat.files')} · {files.length}</SheetTitle>
                      <SheetDescription className="sr-only">{t('chat.navViewedFiles')}</SheetDescription>
                    </SheetHeader>
                    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">{lists}</div>
                  </SheetContent>
                </Sheet>
              </>
            )}
            {desktop && (
              <div className="thin-scroll w-64 shrink-0 overflow-y-auto border-e border-border bg-background">{lists}</div>
            )}

            {/* detail */}
            <div ref={setPane} className={`flex min-w-0 flex-col bg-background ${fsActive ? 'fixed inset-0 z-40' : 'min-h-0 flex-1'}`}>
              {guide && (files.length > 0 || features.length > 0) ? (
                <div ref={guideRef} onScroll={onStream} className="thin-scroll min-h-0 flex-1 overflow-auto" data-changes-guide="">
                  {guideFeatures.map((g) => (
                    <div key={`g:${g.idx}`}>
                      <GuideFeature
                        feature={g.feature}
                        idx={g.idx}
                        refs={g.refs}
                        ownerTitle={(i) => features[i]?.title || ''}
                        onJump={(p) => navigate({ kind: 'file', path: p })}
                        comments={comments.filter((c) => c.target?.kind === 'feature' && c.target?.key === g.feature.title)}
                        addComment={addComment}
                        threadProps={threadProps}
                      />
                      {g.files.map(guideFile)}
                    </div>
                  ))}
                  {guideRest.length > 0 && (
                    <>
                      {features.length > 0 && <div className={SECTION_LABEL} data-guide-rest="">{t('chat.otherFiles')} · {guideRest.length}</div>}
                      {guideRest.map(guideFile)}
                    </>
                  )}
                </div>
              ) : curFeature ? (
                <div className="thin-scroll min-h-0 flex-1 overflow-auto">
                  <ExplainCard label={t('chat.feature')} title={curFeature.title} body={curFeature.summary} dir={curFeature.dir} />
                  {curFeature.details && (
                    <BidiText text={curFeature.details} dir={curFeature.dir} lines className="mx-3.5 -mt-1 mb-3 text-sm leading-relaxed whitespace-pre-wrap text-foreground" />
                  )}
                  <div className={SECTION_LABEL}>{t('chat.filesInFeature')}</div>
                  <div className="flex flex-col gap-px px-1.5">
                    {(curFeature.files || []).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => navigate({ kind: 'file', path: p })}
                        className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start hover:bg-muted coarse:min-h-11"
                      >
                        <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground rtl:-scale-x-100" />
                        <bdi dir="ltr" className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{p}</bdi>
                      </button>
                    ))}
                  </div>
                  <div className="m-3 flex flex-col gap-2">
                    <div className="text-2xs font-medium text-muted-foreground">{t('chat.comments')}</div>
                    <CommentThread comments={featureComments} {...threadProps} />
                    <CommentComposer
                      placeholder={t('chat.commentOnFeature')}
                      onSubmit={(body) => addComment({ kind: 'feature', key: curFeature.title, featureTitle: curFeature.title }, body)}
                    />
                  </div>
                </div>
              ) : !selected ? (
                <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
                  {emptyStateText()}
                </div>
              ) : (
                <>
                  <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-1 low:py-0" data-file-bar="">
                    {fromFeature && (
                      <Tip label={t('chat.backToFeature', { title: fromFeature.title })}>
                        <Button variant="outline" size="xs" onClick={() => go(-1)} className="max-w-40">
                          <ArrowLeftIcon className="rtl:-scale-x-100" />
                          <Truncate text={fromFeature.title} />
                        </Button>
                      </Tip>
                    )}
                    {!desktop && !side && !fullscreen ? (
                      // phone: the file name opens the file list, so the list needs no bar of its own
                      <button type="button" data-file-list="" aria-label={`${t('chat.files')} · ${files.length}`} onClick={() => setListOpen(true)} className="tap flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <Truncate text={selected} className="min-w-0 font-mono text-xs text-muted-foreground"><bdi dir="ltr">{selected}</bdi></Truncate>
                        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      </button>
                    ) : (
                      <Truncate text={selected} className="min-w-0 flex-1 text-start font-mono text-xs text-muted-foreground"><bdi dir="ltr">{selected}</bdi></Truncate>
                    )}
                    {diffLoading && <span className="host-spinner h-3 w-3 shrink-0" />}
                    <div className="flex shrink-0 items-center gap-1.5">
                      {fileIdx >= 0 && files.length > 1 && (
                        <span className="flex items-center" title={t('chat.prevNextFile')}>
                          <Tip label={prevFile ? t('chat.prevFile', { name: baseName(prevFile.path) }) : t('chat.noPrevFile')}>
                            <Button variant="ghost" size="icon-sm" aria-label={t('chat.noPrevFile')} onClick={() => prevFile && navigate({ kind: 'file', path: prevFile.path })} disabled={!prevFile}>
                              <ArrowUpIcon className="size-4" />
                            </Button>
                          </Tip>
                          <span className="min-w-8 text-center text-xs text-muted-foreground tabular-nums select-none">{fileIdx + 1}/{files.length}</span>
                          <Tip label={nextFile ? t('chat.nextFile', { name: baseName(nextFile.path) }) : t('chat.noNextFile')}>
                            <Button variant="ghost" size="icon-sm" aria-label={t('chat.noNextFile')} onClick={() => nextFile && navigate({ kind: 'file', path: nextFile.path })} disabled={!nextFile}>
                              <ArrowDownIcon className="size-4" />
                            </Button>
                          </Tip>
                        </span>
                      )}
                      {!desktop && (
                        <Button variant="ghost" size="icon-sm" onClick={() => setFullscreen((f) => !f)} aria-label={fullscreen ? t('chat.exitFullscreen') : t('chat.fullscreen')}>
                          {fullscreen ? <ShrinkIcon className="size-4" /> : <ExpandIcon className="size-4" />}
                        </Button>
                      )}
                      <Button variant="outline" size="sm" onClick={() => setFileComposer((o) => !o)}>
                        <MessageSquareIcon className="size-3.5" /> {desktop ? t('chat.commentOnFileBtn') : t('chat.commentBtn')}
                      </Button>
                    </div>
                  </div>
                  <div className="thin-scroll min-h-0 flex-1 overflow-auto">
                    <FileNotes
                      path={selected}
                      expl={fileExpl(selected)}
                      comments={fileComments}
                      composer={fileComposer}
                      setComposer={setFileComposer}
                      addComment={addComment}
                      threadProps={threadProps}
                    />
                    <DiffView
                      diff={diff}
                      mode={mode}
                      path={selected}
                      compact={!desktop}
                      comments={lineComments}
                      onAddComment={(target, body) => addComment({ ...target, path: selected }, body)}
                      commentHandlers={threadProps}
                    />
                  </div>
                </>
              )}
            </div>
          </div>

          <ReviewBar count={comments.filter((c) => !c.resolved).length} onSubmit={submitReview} mode={changesMode} desktop={desktop} side={side} mergeReady={mergeReady} approval={approvalInfo} />
        </>
      )}
    </div>
  );
}
