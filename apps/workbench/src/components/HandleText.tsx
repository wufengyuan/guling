// Spec 023 AC11 / AC17: plain text with handle markers. `h_[a-z2-7]{20}` not adjacent to `[a-z2-7_]` (spec 022 boundary)
// becomes a marker "患者 h_abcd…wxyz" with a "显示" button in sessions that offer reveal; a revealed value is shown in
// full with "已显示 · 剩余 mm:ss · 隐藏". Text nodes only (no dangerouslySetInnerHTML); no copy button, no clipboard API.
import { Fragment } from 'react';
import { zh } from '../i18n/zh.ts';
import { isRevealedValue } from '../evidence/revealed.ts';
import { useRevealView } from '../reveal/context.tsx';
import { mmss, useNow } from './time.ts';

const HANDLE_IN_TEXT = /(?<![a-z2-7_])h_[a-z2-7]{20}(?![a-z2-7_])/g;

/** Splits text into plain parts and handles (exported for tests). */
export function splitHandles(text: string): { text: string; handle: boolean }[] {
  const out: { text: string; handle: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(HANDLE_IN_TEXT)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), handle: false });
    out.push({ text: m[0], handle: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), handle: false });
  return out;
}

const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

function Marker({ handle }: { handle: string }) {
  const view = useRevealView();
  const now = useNow(1000);
  const entry = view?.store.get(handle);
  if (entry !== undefined && isRevealedValue(entry)) {
    const label = zh.reveal.entity[entry.entityType];
    return (
      <span className="gl-revealed" data-testid="revealed" title={handle}>
        <mark className="gl-revealed-value">{label === undefined ? entry.value : `${label} ${entry.value}`}</mark>
        <span className="gl-meta"> {zh.reveal.shown(mmss(entry.hideAt - now))} · </span>
        <button type="button" className="gl-link-button" onClick={() => view?.store.hide(handle)}>
          {zh.reveal.hide}
        </button>
      </span>
    );
  }
  const withheld = entry !== undefined && !isRevealedValue(entry) ? zh.reveal.reason[entry.withheld] : undefined;
  return (
    <span className="gl-handle gl-mono" data-testid="handle" title={withheld ?? (view?.allowed === false ? zh.reveal.purposeNone : handle)}>
      {short(handle)}
      {view?.allowed === true && entry === undefined ? (
        <button type="button" className="gl-link-button" data-testid="reveal-one" onClick={() => void view.reveal([handle])}>
          {zh.reveal.show}
        </button>
      ) : null}
    </span>
  );
}

export function HandleText({ text }: { text: string }) {
  const parts = splitHandles(text);
  const view = useRevealView();
  const handles = [...new Set(parts.filter((p) => p.handle).map((p) => p.text))];
  return (
    <>
      {parts.map((p, i) => (p.handle ? <Marker key={i} handle={p.text} /> : <Fragment key={i}>{p.text}</Fragment>))}
      {view?.allowed === true && handles.length >= 2 && handles.some((h) => view.store.get(h) === undefined) ? (
        <button type="button" className="gl-link-button" data-testid="reveal-all" onClick={() => void view.reveal(handles.slice(0, 20))}>
          {zh.reveal.showAll}
        </button>
      ) : null}
    </>
  );
}
