import { useCallback, useState } from 'react';
import { setPrefs, PREF_LIMITS } from '../../lib/prefs.js';
import { useT } from '../../lib/i18n.js';

export default function ResizeHandle() {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  // Drag the inner edge to resize; clamp + persist to prefs.
  const startDrag = useCallback((e) => {
    e.preventDefault();
    setDragging(true);
    const [lo, hi] = PREF_LIMITS.rail;
    const onMove = (ev) => {
      // RTL puts the rail on the right, so its width grows as the cursor moves
      // left — measure from the correct edge based on the live document dir.
      const rtl = document.documentElement.dir === 'rtl';
      const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
      const x = (rtl ? window.innerWidth - ev.clientX : ev.clientX) / scale;
      const w = Math.min(hi, Math.max(lo, x));
      setPrefs({ railWidth: w });
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);
  const rtl = document.documentElement.dir === 'rtl';
  return (
    <div
      onMouseDown={startDrag}
      title={t('rail.dragToResize')}
      className={`absolute top-0 z-30 h-full w-1 cursor-col-resize transition-colors ${
        rtl ? 'left-0' : 'right-0'
      } ${dragging ? 'bg-foreground/25' : 'hover:bg-foreground/15'}`}
      style={{ transform: rtl ? 'translateX(-2px)' : 'translateX(2px)' }}
    />
  );
}
