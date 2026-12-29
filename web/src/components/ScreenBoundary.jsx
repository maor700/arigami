// Keeps a failure inside the screen that failed: the rail, the open session and the drafts stay. A screen is a file that
// loads on its first visit, so a short disconnection or an update of the host is enough to make it fail.
import { Component, lazy } from 'react';
import { t } from '../lib/i18n.js';
import { reloadKeepingDrafts } from '../lib/store.js';
import { Button } from './ui/index.js';

const failed = new Set(); // the loaders that failed: lazy() keeps a failure, so each needs a new one before a retry
const isLoadError = (e) => !!e?.screenLoad;

/** lazy() for a screen whose load can be tried again. */
export function lazyScreen(load, name = 'default') {
  let Loaded, current = load, tries = 0;
  const arm = () => {
    Loaded = lazy(() => current().then((m) => ({ default: m[name] }), (cause) => {
      failed.add(arm);
      const message = cause?.message || String(cause);
      // The browser keeps a failed import for the address, so only another address makes a new request.
      const [url] = /https?:\/\/\S+\.js/.exec(message) || [];
      const again = async () => {
        const m = await (url ? import(/* @vite-ignore */ `${url}?retry=${++tries}`) : load());
        current = async () => m;
      };
      throw Object.assign(new Error(message), { screenLoad: true, cause, load: again });
    }));
  };
  arm();
  return function Screen(props) { return <Loaded {...props} />; };
}

export default class ScreenBoundary extends Component {
  state = { error: null, busy: false };
  static getDerivedStateFromError(error) { return { error, busy: false }; }
  componentDidCatch(error, info) { console.error('[screen]', error, info?.componentStack); }

  // The live connection can outlive a short network failure, so its return alone does not tell when to try again.
  componentDidMount() { this.timer = setInterval(() => { if (isLoadError(this.state.error) && !this.state.busy) this.retry({ byPerson: false }); }, this.props.retryMs ?? 4000); }
  componentWillUnmount() { clearInterval(this.timer); }

  componentDidUpdate(prev) {
    if (this.state.error && prev.view !== this.props.view) return this.show();
    if (this.props.online && !prev.online && isLoadError(this.state.error)) this.retry({ byPerson: false });
  }

  show = () => {
    for (const arm of failed) arm();
    failed.clear();
    this.setState({ error: null, busy: false });
  };

  retry = async ({ byPerson = true } = {}) => {
    const { error } = this.state;
    if (!isLoadError(error)) return this.show();
    if (byPerson) this.setState({ busy: true });
    try {
      await error.load();
    } catch {
      // The host answers and the file still does not load: it belongs to a version that is gone.
      const up = byPerson && await fetch('/__health', { cache: 'no-store' }).then((r) => r.ok, () => false);
      if (up) await reloadKeepingDrafts();
      if (byPerson) this.setState({ busy: false });
      return;
    }
    if (this.state.error === error) this.show();
  };

  render() {
    const { error, busy } = this.state;
    if (!error) return this.props.children;
    const { overlay, onClose } = this.props;
    const load = isLoadError(error);
    const box = (
      <div role="alert" data-screen-error={load ? 'load' : 'crash'} className="flex max-w-sm flex-col items-center gap-3 text-center">
        <div className="text-sm font-medium text-foreground">{t(load ? 'chrome.screenError.load' : 'chrome.screenError.crash')}</div>
        <div className="text-xs text-muted-foreground">{t(load ? 'chrome.screenError.loadHint' : 'chrome.screenError.crashHint')}</div>
        <div className="flex gap-2">
          <Button variant="primary" size="sm" disabled={busy} onClick={() => this.retry()}>{t('chrome.screenError.retry')}</Button>
          {onClose && <Button variant="outline" size="sm" onClick={() => { this.show(); onClose(); }}>{t('chrome.screenError.close')}</Button>}
        </div>
      </div>
    );
    if (overlay) return <div className="fixed inset-x-4 bottom-4 z-50 mx-auto flex w-fit rounded-lg border border-border bg-popover p-4 shadow-pop">{box}</div>;
    return <div className="flex min-h-0 flex-1 items-center justify-center p-6">{box}</div>;
  }
}
