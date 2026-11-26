// 2026-11-26 (DSH, user report): the divider between the conversation and the right panel can be dragged. The panel's
// width is kept per member in localStorage; double-click resets it; while dragging a transparent shield covers the page
// so the plugin frames (iframes) do not swallow the pointer.
import { useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent } from 'react';

export const PANEL_DEFAULT = 380;
export const PANEL_MIN = 300;
/** The conversation column keeps at least this much. */
export const MAIN_MIN = 360;

const key = (memberId: string) => `guling.rightPanelWidth.${memberId}`;

function sidebarWidth(): number {
  const side = document.querySelector('.gl-side');
  return side instanceof HTMLElement ? side.getBoundingClientRect().width : 0;
}

function load(memberId: string): number | undefined {
  try {
    const v = Number(localStorage.getItem(key(memberId)));
    return Number.isFinite(v) && v >= PANEL_MIN ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The largest panel width that leaves the conversation `MAIN_MIN` (and never below `PANEL_MIN`). */
export function panelMax(viewport: number, sidebar: number): number {
  return Math.max(PANEL_MIN, viewport - sidebar - MAIN_MIN);
}

export function clampPanel(width: number, viewport: number, sidebar: number): number {
  return Math.round(Math.min(panelMax(viewport, sidebar), Math.max(PANEL_MIN, width)));
}

/** The member's panel width (undefined: the default), set by the splitter and kept in localStorage. */
export function usePanelWidth(memberId: string) {
  // Per member: another member's width is read afresh (derived, not reset in an effect).
  const [state, setState] = useState<{ memberId: string; width: number | undefined }>(() => ({ memberId, width: load(memberId) }));
  const width = state.memberId === memberId ? state.width : load(memberId);
  const setWidth = useCallback(
    (w: number | undefined) => {
      setState({ memberId, width: w });
      try {
        if (w === undefined) localStorage.removeItem(key(memberId));
        else localStorage.setItem(key(memberId), String(w));
      } catch {
        // storage unavailable: the width lasts for this page only
      }
    },
    [memberId],
  );
  return [width, setWidth] as const;
}

/**
 * The vertical divider left of the right panel. `onResize` gets the new panel width (clamped); `onReset` (double-click)
 * goes back to the default layout. Arrow keys move it by 16 px for keyboard users.
 */
export function Splitter(p: { width: number; onResize(width: number): void; onReset(): void; onDragging?(dragging: boolean): void }) {
  const [drag, setDrag] = useState<{ startX: number; startWidth: number } | undefined>();
  const moveTo = (w: number) => p.onResize(clampPanel(w, window.innerWidth, sidebarWidth()));
  useEffect(() => {
    if (drag === undefined) return;
    const move = (e: globalThis.PointerEvent) => moveTo(drag.startWidth + (drag.startX - e.clientX));
    const up = () => {
      setDrag(undefined);
      p.onDragging?.(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  });
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // The panel's rendered width (it may be the wide view or capped by the window), not the stored one.
    const panel = document.querySelector('.gl-right');
    const startWidth = panel instanceof HTMLElement && panel.getBoundingClientRect().width > 0 ? panel.getBoundingClientRect().width : p.width;
    setDrag({ startX: e.clientX, startWidth });
    p.onDragging?.(true);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      moveTo(p.width + (e.key === 'ArrowLeft' ? 16 : -16));
    }
  };
  return (
    <>
      <div
        className={`gl-splitter${drag !== undefined ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右侧面板宽度，双击恢复默认"
        aria-valuenow={p.width}
        aria-valuemin={PANEL_MIN}
        title="拖动调整宽度，双击恢复默认"
        tabIndex={0}
        data-testid="right-splitter"
        onPointerDown={onPointerDown}
        onDoubleClick={p.onReset}
        onKeyDown={onKeyDown}
      />
      {/* While dragging, a transparent layer over everything: iframes (plugin panels) would otherwise take the pointer. */}
      {drag !== undefined ? <div className="gl-drag-shield" data-testid="drag-shield" /> : null}
    </>
  );
}
