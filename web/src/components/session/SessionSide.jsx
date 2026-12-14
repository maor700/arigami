import { screenPanelOpen, useStore } from '../../lib/store.js';
import ScreenSidePanel from '../ScreenSidePanel.jsx';

// What docks beside the chat of the visible session. Today: the machine panel (desktop only), opened by the header's
// 🖥 chip.
export default function SessionSide({ session }) {
  const s = useStore();
  return screenPanelOpen(s, session.id) ? <ScreenSidePanel session={session} /> : null;
}
