import { api } from './api.js';
import { t } from './i18n.js';

/** POST /sessions. The host answers a missing folder with {needs_setup} and no session: here that is an error with a reason. */
export async function createSession(payload) {
  const session = await api.post('/sessions', payload);
  if (session?.id) return session;
  if (session?.needs_setup && payload.cwd) throw Object.assign(new Error(t('launcher.folder.missing', { path: payload.cwd })), { code: 'no-folder' });
  throw new Error(session?.why || session?.reason || t('launcher.empty.notCreated'));
}
