import { fmtDateTime } from './time.js';

const wall = (at, timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(at);

/** The time now on the clock of the host ("06:05"), or '' when this browser shows the same time. */
export function hostClock(zone, now = new Date()) {
  if (!zone) return '';
  try {
    const there = wall(now, zone);
    return there === wall(now) ? '' : there.slice(-5);
  } catch {
    return '';
  }
}

/** A one-time schedule as text. A value without an offset is a time on the clock of the host, so it is not converted. */
export function onceText(value, zone) {
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(value) || !hostClock(zone)) return fmtDateTime(value);
  return `${String(value).replace('T', ' ')} (${zone})`;
}

/** The value of a datetime-local field is a time on the clock of the reader. */
export const onceValue = (local) => new Date(local).toISOString();
