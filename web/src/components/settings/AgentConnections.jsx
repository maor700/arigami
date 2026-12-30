// A2 — an agent's connections ("Belongs to: <agent>"). One presentational list
// (AgentConnections — pure props, SSR-testable) and its container
// (AgentConnectionsPanel — fetches GET /__api/agents/:slug/connections, re-reads
// on every setup.* bus event, wires connect / disconnect FOR the agent).
// Used by the Agent page (the Connections tab) and by Settings → Connections when the
// "Belongs to" filter points at an agent.
//
// Rows: the OWNABLE capabilities (identity, composio:*) say where they
// resolved from — the agent's own connection, the host's shared one (a
// fallback the agent inherits), or nothing; host-level capabilities (claude,
// git, whatsapp, desktop…) are listed as shared-by-nature. The agent's Chrome
// profile line says whether agents/<slug>/browser exists yet.
import { useCallback, useEffect, useState } from 'react';
import { capText } from '../../lib/capText.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../ChatIcon.jsx';
import { useStore } from '../../lib/store.js';
import { toastError } from '../../lib/toast.js';
import { confirmDialog } from '../../lib/confirm.js';
import * as setupApi from '../../lib/setup-api.js';
import { capTitle, capFamily, isVoiceFamily } from '../setup/registry.js';
import ConnectDialog from './ConnectDialog.jsx';
import { StatusPill, BTN_SM, ROW, LIST, fmtWhen } from './shared.jsx';
import { faCheck, faGlobe } from '@fortawesome/free-solid-svg-icons';

const HIDDEN = new Set(['telemetry', 'push']); // host-only toggles that mean nothing per agent

export function AgentConnections({ agent, data, busy = false, onConnect, onDisconnect }) {
  const t = useT();
  const owner = setupApi.ownerOfAgent(agent.slug);
  const caps = data?.capabilities || [];
  const own = caps.filter((c) => c.ownable);
  // Voice & phone providers are host-level too, but listed only once one holds a key (docs/VOICE.md).
  const host = caps.filter((c) => !c.ownable && !HIDDEN.has(c.id) && capFamily(c.id) !== 'repo' && (!isVoiceFamily(c.id) || c.ok || c.data?.hasKey));
  const audit = (data?.audit || []).slice(-8).reverse();
  const pill = (c) => {
    if (!c.ok) return <StatusPill status="todo" label={t('agent.conn.none')} />;
    if (c.resolvedFrom === owner) return <StatusPill status="ok" label={t('agent.conn.own')} />;
    return <StatusPill status="ok" label={t('agent.conn.shared')} />;
  };
  return (
    <div data-agent-connections={agent.slug} className="flex flex-col gap-3">
      <div className="rounded-lg border border-hair p-3">
        <div className="mb-1 text-xs font-medium text-fgdim">{t('agent.conn.ownTitle')}</div>
        <div className="mb-2 text-xs text-fgdim">{t('agent.conn.ownHint', { name: agent.name })}</div>
        <div className={LIST}>
          {own.map((c) => (
            <div key={c.id} data-agent-cap={c.id} data-resolved={c.resolvedFrom || 'none'} className={`${ROW} max-sm:flex-wrap`}>
              {pill(c)}
              <span className="min-w-0 flex-1 basis-32">
                <bdi className="block truncate font-medium">{capTitle(t, c.id)}</bdi>
                {capText(c, t) && <span dir="auto" title={c.detail} className="ui-start block truncate text-xs text-fgdim">{capText(c, t)}</span>}
              </span>
              {c.ok && c.resolvedFrom === owner && (
                <button type="button" disabled={busy} onClick={() => onDisconnect?.(c)} className="cursor-pointer text-xs text-fgdim hover:text-err coarse:min-h-11 coarse:min-w-11">{t('agent.conn.disconnect')}</button>
              )}
              <button type="button" disabled={busy} className={c.ok && c.resolvedFrom === owner ? 'cursor-pointer text-xs text-fgdim hover:text-fg coarse:min-h-11' : BTN_SM} onClick={() => onConnect?.(c)}>
                {c.ok && c.resolvedFrom === owner ? <><Icon icon={faCheck} /> {t('setup.connections.reconnect')}</> : t('agent.conn.connect')}
              </button>
            </div>
          ))}
        </div>
        <div data-agent-browser={data?.browserProfile ? 'on' : 'off'} className="mt-2 flex items-center gap-2 text-xs">
          <StatusPill status={data?.browserProfile ? 'ok' : 'off'} label={data?.browserProfile ? t('setup.connections.on') : t('setup.connections.off')} />
          <span className="font-medium">{t('agent.conn.browser')}</span>
          <span className="text-fgdim">{data?.browserProfile ? t('agent.conn.browserOn') : t('agent.conn.browserOff')}</span>
        </div>
      </div>
      <div className="rounded-lg border border-hair p-3">
        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-fgdim"><Icon icon={faGlobe} /> {t('agent.conn.hostTitle')}</div>
        <div className="mb-2 text-xs text-fgdim">{t('agent.conn.hostHint')}</div>
        <div className={LIST}>
          {host.map((c) => (
            <div key={c.id} className={`${ROW} max-sm:flex-wrap`}>
              <StatusPill status={c.ok ? 'ok' : 'todo'} label={c.ok ? t('setup.connections.on') : t('setup.connections.off')} />
              <span className="min-w-0 flex-1 basis-32">
                <bdi className="block truncate font-medium">{capTitle(t, c.id)}</bdi>
                {capText(c, t) && <span dir="auto" title={c.detail} className="ui-start block truncate text-xs text-fgdim">{capText(c, t)}</span>}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="rounded-lg border border-hair p-3">
        <div className="mb-2 text-xs font-medium text-fgdim">{t('setup.connections.audit')}</div>
        {audit.length === 0 ? (
          <div className="text-xs text-fgdim">{t('setup.connections.noAudit')}</div>
        ) : (
          <div dir="ltr" className="max-h-[160px] overflow-auto font-mono text-xs text-fgdim">
            {audit.map((a, i) => (
              <div key={i} className="flex flex-wrap gap-x-2 border-b border-hair py-1 last:border-b-0">
                <span>{fmtWhen(a.at)}</span>
                <span className="font-medium text-fg">{a.capability}</span>
                <span>{a.mode}</span>
                <span className={a.result === 'done' || a.result === 'already' ? 'text-ok' : a.result === 'failed' ? 'text-err' : ''}>{a.result}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function AgentConnectionsPanel({ agent }) {
  const t = useT();
  const { setupTick } = useStore();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState(null);
  const owner = setupApi.ownerOfAgent(agent.slug);
  const load = useCallback(() => {
    setupApi.agentConnections(agent.slug).then(setData).catch((e) => toastError(String(e?.message || e)));
  }, [agent.slug]);
  useEffect(() => { load(); }, [load, setupTick]);
  const disconnect = async (c) => {
    const ok = await confirmDialog({ title: t('agent.conn.disconnectConfirm', { name: capTitle(t, c.id), agent: agent.name }), body: '', confirmLabel: t('agent.conn.disconnect'), danger: true });
    if (!ok) return;
    setBusy(true);
    try { await setupApi.disconnect(c.id, owner); load(); } catch (e) { toastError(String(e?.message || e)); } finally { setBusy(false); }
  };
  if (!data) return <div className="text-xs text-fgdim">{t('dialogs.loading')}</div>;
  return (
    <>
      <AgentConnections agent={agent} data={data} busy={busy} onConnect={setDialog} onDisconnect={disconnect} />
      {dialog && <ConnectDialog cap={dialog} identity={data.identity} owner={owner} onClose={() => setDialog(null)} onChanged={load} />}
    </>
  );
}
