import { useEffect, useRef } from 'react';

// The Back button of a phone closes the drawer, sheet or dialog on top before it leaves the page.
// Each open layer owns one history entry with the address of the page below it. `state.layer` is its depth.
const layers = [];
let timer = 0;
let moving = false;
let keepHash = null;

const depth = () => window.history.state?.layer || 0;

/** The current history entry belongs to a layer, so a new page takes its place. */
export const onLayerEntry = () => typeof window !== 'undefined' && depth() > 0;

// Makes the history as deep as the open layers. In a timer, because one tap can close a layer and open a page or the next layer.
function settle() {
  timer = 0;
  if (moving) return;
  const have = depth();
  if (have < layers.length) {
    for (let n = have + 1; n <= layers.length; n += 1) window.history.pushState({ layer: n }, '');
  } else if (have > layers.length) {
    moving = true;
    keepHash = window.location.hash;
    window.history.go(layers.length - have);
  }
}
const settleSoon = () => {
  if (!timer) timer = setTimeout(settle, 0);
};

function onPop() {
  if (moving) {
    moving = false;
    // the session can open another tab from inside a layer, and the entry below still has the old one
    if (keepHash !== window.location.hash) window.history.replaceState(window.history.state, '', keepHash || '#/');
  } else {
    for (const layer of layers.slice(depth()).reverse()) layer.close();
  }
  settleSoon();
}

export function addLayer(close) {
  if (!layers.length) {
    window.removeEventListener('popstate', onPop);
    window.addEventListener('popstate', onPop);
  }
  const layer = { close };
  layers.push(layer);
  settleSoon();
  return () => {
    layers.splice(layers.indexOf(layer), 1);
    settleSoon();
  };
}

export function useBackLayer(open, close) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open || !window.matchMedia?.('(pointer: coarse)').matches) return;
    return addLayer(() => closeRef.current?.());
  }, [open]);
}
