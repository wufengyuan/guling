// 2026-11-26 (DSH, user report): the divider between the conversation and the right panel.
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clampPanel, MAIN_MIN, PANEL_MIN, Splitter, usePanelWidth } from '../src/shell/Splitter.tsx';

function Harness({ memberId }: { memberId: string }) {
  const [width, setWidth] = usePanelWidth(memberId);
  const [wide, setWide] = useState(true);
  return (
    <div>
      <aside className="gl-side" />
      <Splitter width={width ?? 380} onResize={(w) => (setWide(false), setWidth(w))} onReset={() => (setWide(false), setWidth(undefined))} />
      <aside data-testid="panel" data-width={width ?? 'default'} data-wide={wide ? '1' : '0'}>
        <iframe title="plugin" sandbox="" />
      </aside>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
});
afterEach(() => localStorage.clear());

describe('右侧面板分隔条', () => {
  it('clamps between the minimum and what leaves the conversation its minimum', () => {
    expect(clampPanel(100, 1600, 264)).toBe(PANEL_MIN);
    expect(clampPanel(5000, 1600, 264)).toBe(1600 - 264 - MAIN_MIN);
    // A collapsed sidebar leaves room for a wider panel.
    expect(clampPanel(5000, 1600, 56)).toBe(1600 - 56 - MAIN_MIN);
    expect(clampPanel(500, 1600, 264)).toBe(500);
    // A tiny window never goes below the minimum.
    expect(clampPanel(500, 500, 264)).toBe(PANEL_MIN);
  });

  it('drags (with a shield over the plugin frames), keeps the width per member, double-click resets', () => {
    const { unmount } = render(<Harness memberId="m1" />);
    const bar = screen.getByTestId('right-splitter');
    expect(screen.queryByTestId('drag-shield')).toBeNull();
    fireEvent.pointerDown(bar, { button: 0, clientX: 1200 });
    // While dragging, a transparent layer covers the iframe so it cannot swallow the pointer.
    expect(screen.getByTestId('drag-shield')).toBeTruthy();
    fireEvent.pointerMove(window, { clientX: 1000 });
    expect(screen.getByTestId('panel').dataset.width).toBe('580');
    expect(screen.getByTestId('panel').dataset.wide).toBe('0');
    fireEvent.pointerMove(window, { clientX: 0 });
    expect(screen.getByTestId('panel').dataset.width).toBe(String(1600 - MAIN_MIN));
    fireEvent.pointerMove(window, { clientX: 1590 });
    expect(screen.getByTestId('panel').dataset.width).toBe(String(PANEL_MIN));
    fireEvent.pointerMove(window, { clientX: 1100 });
    fireEvent.pointerUp(window);
    expect(screen.queryByTestId('drag-shield')).toBeNull();
    expect(localStorage.getItem('guling.rightPanelWidth.m1')).toBe('480');
    unmount();
    // The same member gets the width back; another member has the default.
    const again = render(<Harness memberId="m1" />);
    expect(screen.getByTestId('panel').dataset.width).toBe('480');
    again.unmount();
    render(<Harness memberId="m2" />);
    expect(screen.getByTestId('panel').dataset.width).toBe('default');
  });

  it('double-click goes back to the default layout; arrow keys move it', () => {
    localStorage.setItem('guling.rightPanelWidth.m1', '700');
    render(<Harness memberId="m1" />);
    const bar = screen.getByTestId('right-splitter');
    expect(screen.getByTestId('panel').dataset.width).toBe('700');
    fireEvent.keyDown(bar, { key: 'ArrowLeft' });
    expect(screen.getByTestId('panel').dataset.width).toBe('716');
    fireEvent.doubleClick(bar);
    expect(screen.getByTestId('panel').dataset.width).toBe('default');
    expect(localStorage.getItem('guling.rightPanelWidth.m1')).toBeNull();
  });
});
