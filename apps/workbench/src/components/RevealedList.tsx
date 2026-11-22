// Spec 023 AC17: the evidence panel lists the values currently shown in this session and their remaining time. Built
// only from minted `RevealedValue`s (the reveal client); nothing from events or instance reports.
import { zh } from '../i18n/zh.ts';
import { useRevealView } from '../reveal/context.tsx';
import { mmss, useNow } from './time.ts';

export function RevealedList() {
  const view = useRevealView();
  const now = useNow(1000);
  const shown = view?.store.revealed() ?? [];
  if (shown.length === 0) return null;
  return (
    <div data-testid="revealed-list" style={{ marginBottom: 12 }}>
      <div className="gl-serif">{zh.reveal.evidenceTitle}</div>
      {shown.map((v) => (
        <div key={v.handle} className="gl-meta">
          <span className="gl-mono">{v.handle}</span> → <mark className="gl-revealed-value">{v.value}</mark> {zh.reveal.shown(mmss(v.hideAt - now))}
        </div>
      ))}
    </div>
  );
}
