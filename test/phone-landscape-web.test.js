import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { WIDE } from '../web/src/lib/useMedia.js';
import { installViewportTracking } from '../web/src/lib/viewport.js';

const real = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame };
afterEach(() => {
  globalThis.window = real.window;
  globalThis.document = real.document;
  globalThis.requestAnimationFrame = real.raf;
});

function visible(height, { layout = height, scale = 1, touch = true } = {}) {
  const attributes = new Set();
  const root = {
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    toggleAttribute: (name, on) => (on ? attributes.add(name) : attributes.delete(name)),
  };
  globalThis.window = { matchMedia: () => ({ matches: touch }), innerHeight: layout, scrollY: 0, scrollTo() {}, visualViewport: { height, scale, offsetTop: 0, addEventListener() {}, removeEventListener() {} } };
  globalThis.document = { documentElement: root };
  installViewportTracking();
  return attributes.has('data-short');
}

test('the md: styles and the desktop layout switch on the same query', () => {
  const css = readFileSync(new URL('../web/src/index.css', import.meta.url), 'utf8');
  expect(css).toContain(`@custom-variant md {\n  @media ${WIDE} { @slot; }`);
});

test('an open keyboard on a phone on its side marks the page as short, on iOS and on Android', () => {
  expect(visible(170, { layout: 360 })).toBe(true);
  expect(visible(170)).toBe(true);
});

test('a phone held upright with an open keyboard, or a zoomed page, is not short', () => {
  expect(visible(508, { layout: 844 })).toBe(false);
  expect(visible(200, { layout: 390, scale: 2 })).toBe(false);
});

test('a low window on a desktop is not short', () => {
  expect(visible(280, { touch: false })).toBe(false);
});
