import { MenuIcon } from 'lucide-react';
import { Button } from './ui/button.jsx';
import { useT } from '../lib/i18n.js';

// Phones: the hamburger a view's own header hosts, so the app adds no top bar above it.
export default function RailMenuButton({ className = '' }) {
  const t = useT();
  return (
    <Button variant="ghost" size="icon-sm" data-rail-menu="" aria-label={t('rail.openSessions')} onClick={() => window.dispatchEvent(new CustomEvent('host:open-rail'))} className={`-ms-2 md:hidden ${className}`}>
      <MenuIcon />
    </Button>
  );
}
