// What a connection row says under its name. The host writes `detail` in English for a terminal, so the row builds its own line
// from the state, and says nothing when the pill next to it already says it all.
export function capText(cap, t) {
  const d = cap?.data || {};
  if (cap?.ok) {
    const engines = d.heldBy === 'engine' && d.engines?.length ? t('mcp.card.engineOnly', { engines: d.engines.join(', ') }) : '';
    return [d.email || d.user || d.httpsUrl || '', engines].filter(Boolean).join(' · ');
  }
  if (d.stale) return t('agent.conn.stale');
  if (d.cli === false) return t('agent.conn.noCli');
  if (d.engine && d.engines?.length) return t('agent.conn.otherEngine', { have: d.engines.join(', '), need: d.engine });
  if (d.auth === 'oauth-byo-client') return t('agent.conn.ownApp');
  if (d.unknown) return t('agent.conn.unknown');
  if (d.hasKey === false && String(cap?.id).startsWith('composio:')) return t('agent.conn.noComposio');
  return '';
}
