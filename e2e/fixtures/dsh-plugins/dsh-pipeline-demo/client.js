window.__ModuleLoader__.load({
  id: '@guling-fixture/dsh-pipeline-demo',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;
    const ID = '@guling-fixture/dsh-pipeline-demo';
    const KIND = 'guling-demo-pipeline';
    const API = '/guling-demo-pipeline';
    const TITLE = '医疗数据治理流水线';
    const STAGES = [['collect', '数据采集'], ['profile', '数据探查'], ['map', '字段映射'], ['clean', '数据清洗'], ['standardize', '术语标准化'], ['qc', '质量校验'], ['deidentify', '隐私脱敏'], ['load', '入库输出']];
    const COLORS = ['#4f6ef7', '#2f8ae8', '#16a3b8', '#18b17d', '#7a5af5', '#f08c00', '#e0457b', '#5b6577'];
    const PACE = { 实时: 0, 正常: 600, 慢速: 1200 };

    const CSS = `
.gdp { font-size: 13px; color: var(--dsw-alias-label-primary); }
.gdp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.gdp-title { font-size: 18px; font-weight: 600; margin: 0; }
.gdp-sub { color: var(--dsw-alias-label-tertiary); margin-top: 4px; }
.gdp-badge { border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; padding: 3px 10px; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.gdp-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: var(--dsw-alias-state-idle-primary); }
.gdp-dot.ok { background: var(--dsw-alias-state-success-primary); }
.gdp-dot.bad { background: var(--dsw-alias-state-error-primary); }
.gdp-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); padding: 14px; margin-top: 14px; background: var(--dsw-alias-bg-layer-1); }
.gdp-drop { border: 1px dashed var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm); padding: 12px; display: flex; align-items: center; gap: 10px; }
.gdp-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.gdp-seg { display: inline-flex; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; overflow: hidden; }
.gdp-seg button { border: 0; background: transparent; padding: 4px 10px; cursor: pointer; font: inherit; color: var(--dsw-alias-label-secondary); }
.gdp-seg button.on { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); font-weight: 600; }
.gdp-btn { border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-button-elevated-fill); border-radius: 8px; padding: 6px 12px; cursor: pointer; font: inherit; }
.gdp-btn.primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-inverted); border-color: transparent; }
.gdp-btn:disabled { opacity: .5; cursor: default; }
.gdp-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; margin-top: 8px; }
.gdp-flow { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 18px 14px; margin-top: 12px; }
.gdp-node { position: relative; border-radius: 10px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); transition: transform .2s; }
.gdp-node .bar { height: 4px; border-radius: 2px; margin: -10px -10px 8px; }
.gdp-node .n { font-weight: 600; }
.gdp-node .v { color: var(--dsw-alias-label-secondary); margin-top: 2px; }
.gdp-node.idle { opacity: .55; }
.gdp-node.active { animation: gdp-blink .6s ease-in-out infinite alternate; transform: translateY(-2px); }
.gdp-node.done .n::after { content: ' ✓'; color: var(--dsw-alias-state-success-primary); }
@keyframes gdp-blink { from { box-shadow: 0 0 0 0 rgba(79,110,247,.0); } to { box-shadow: 0 0 0 4px rgba(79,110,247,.25); } }
.gdp-pipe { height: 6px; border-radius: 3px; margin-top: 10px; background: repeating-linear-gradient(90deg, var(--dsw-alias-state-business-primary) 0 12px, transparent 12px 20px); background-size: 40px 6px; animation: gdp-flow 0.8s linear infinite; opacity: .35; }
.gdp-pipe.still { animation: none; }
@keyframes gdp-flow { to { background-position: 40px 0; } }
.gdp-bins { display: flex; gap: 12px; margin-top: 12px; }
.gdp-bin { border-radius: 8px; padding: 6px 12px; color: #fff; font-weight: 600; }
.gdp-kpis { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; margin-top: 14px; }
.gdp-kpi .k { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.gdp-kpi .v { font-size: 22px; font-weight: 600; margin-top: 2px; }
.gdp-kpi .v.good { color: var(--dsw-alias-state-success-primary); }
.gdp-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-l2); margin-top: 14px; }
.gdp-tabs button { border: 0; background: none; padding: 6px 10px; cursor: pointer; font: inherit; color: var(--dsw-alias-label-secondary); border-bottom: 2px solid transparent; }
.gdp-tabs button.on { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.gdp-table { width: 100%; border-collapse: collapse; margin-top: 8px; }
.gdp-table td, .gdp-table th { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.gdp-mono { font-family: var(--ds-font-family-code); font-size: 12px; word-break: break-all; }
.gdp-err { color: var(--dsw-alias-state-error-primary); margin-top: 8px; }
`;

    function Icon(props) {
      const s = (props && props.size) || 20;
      return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M7 14h2.5l1.5-4 2 6 1.5-3H17', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    async function getJson(path) {
      const r = await fetch(API + path, { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      return j;
    }

    function Status() {
      const [s, setS] = useState({ state: 'starting' });
      useEffect(() => {
        let alive = true;
        let timer;
        const tick = () => getJson('/status').then((v) => { if (alive) setS(v); return v; }, (e) => { if (alive) setS({ state: 'failed', error: e.message }); }).then((v) => { if (alive && (!v || v.state === 'starting')) timer = setTimeout(tick, 1500); });
        tick();
        return () => { alive = false; clearTimeout(timer); };
      }, []);
      const cls = s.state === 'ready' ? 'ok' : s.state === 'failed' ? 'bad' : '';
      const text = s.state === 'ready' ? `后端就绪 · Python ${s.python}` : s.state === 'failed' ? `后端不可用${s.error ? `：${s.error}` : ''}` : '后端启动中…';
      return h('span', { className: 'gdp-badge', 'data-testid': 'gdp-status' }, h('span', { className: `gdp-dot ${cls}` }), text);
    }

    function Panel() {
      const [pace, setPace] = useState('正常');
      const [file, setFile] = useState(null);
      const [running, setRunning] = useState(false);
      const [result, setResult] = useState(null);
      const [shown, setShown] = useState(-1);
      const [tab, setTab] = useState('stages');
      const [error, setError] = useState('');
      const [sample, setSample] = useState('');
      const timers = useRef([]);
      useEffect(() => () => timers.current.forEach(clearTimeout), []);

      async function start(useSample) {
        setError('');
        setRunning(true);
        setResult(null);
        setShown(-1);
        timers.current.forEach(clearTimeout);
        try {
          const body = useSample || !file ? '' : await file.text();
          const name = useSample || !file ? '' : `?name=${encodeURIComponent(file.name)}`;
          const r = await fetch(`${API}/run${name}`, { method: 'POST', headers: { 'content-type': 'text/csv' }, body });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
          setResult(j);
          const step = PACE[pace];
          if (step === 0) setShown(STAGES.length);
          else STAGES.forEach((_, i) => timers.current.push(setTimeout(() => setShown(i + 1), step * (i + 1))));
        } catch (e) {
          setError(e.message);
        } finally {
          setRunning(false);
        }
      }
      async function toggleSample() {
        if (sample) return setSample('');
        const r = await fetch(`${API}/sample.csv`);
        setSample((await r.text()).split('\n').slice(0, 8).join('\n'));
      }

      const stages = result ? result.stages : [];
      const finished = result && shown >= STAGES.length;
      const flow = h('div', { className: 'gdp-flow', 'data-testid': 'gdp-flow' }, STAGES.map(([key, name], i) => {
        const s = stages.find((x) => x.key === key);
        const state = !result ? 'idle' : i < shown ? 'done' : i === shown ? 'active' : 'idle';
        return h('div', { key, className: `gdp-node ${state}`, 'data-testid': `gdp-stage-${key}` },
          h('div', { className: 'bar', style: { background: COLORS[i] } }),
          h('div', { className: 'n' }, name),
          h('div', { className: 'v' }, s && i < shown ? `${s.out} 行 · ${s.ms} ms` : '待执行'));
      }));
      const kpi = result && result.kpi;
      const tabs = [['stages', '阶段详情'], ['quality', '质量报告'], ['mapping', '字段映射'], ['log', '运行日志'], ['outputs', '输出文件']];
      let detail = null;
      if (finished) {
        if (tab === 'stages') detail = h('table', { className: 'gdp-table' }, h('tbody', null, stages.map((s) => h('tr', { key: s.key }, h('td', null, s.name), h('td', null, `${s.in} → ${s.out}`), h('td', null, `${s.ms} ms`), h('td', null, s.issues.join('；'))))));
        if (tab === 'quality') detail = h('table', { className: 'gdp-table' }, h('tbody', null, [['完整性', 'completeness'], ['有效性', 'validity'], ['一致性', 'consistency'], ['唯一性', 'uniqueness'], ['规范性', 'conformity']].map(([n, k]) => h('tr', { key: k }, h('td', null, n), h('td', null, `${result.quality[k]}`)))));
        if (tab === 'mapping') detail = h('table', { className: 'gdp-table' }, h('tbody', null, result.mapping.map((m) => h('tr', { key: m.standard }, h('td', null, m.source), h('td', null, '→'), h('td', { className: 'gdp-mono' }, m.standard)))));
        if (tab === 'log') detail = h('pre', { className: 'gdp-mono' }, result.log.join('\n'));
        if (tab === 'outputs') detail = h('div', null, result.outputs.map((o) => h('div', { key: o, className: 'gdp-mono' }, o)));
      }

      return h('div', { className: 'gdp', 'data-testid': 'gdp-panel' },
        h('style', null, CSS),
        h('div', { className: 'gdp-head' },
          h('div', null, h('h2', { className: 'gdp-title' }, TITLE), h('div', { className: 'gdp-sub' }, STAGES.map((s) => s[1].replace(/^数据|输出$/g, '')).join(' → '))),
          h(Status)),
        h('div', { className: 'gdp-card' },
          h('label', { className: 'gdp-drop' }, h(Icon, { size: 22 }),
            h('div', null, h('div', { style: { fontWeight: 600 } }, file ? file.name : '选择 CSV 文件'), h('div', { className: 'gdp-hint', style: { marginTop: 2 } }, '首行为表头，最大 16 MB')),
            h('input', { type: 'file', accept: '.csv,text/csv', style: { display: 'none' }, onChange: (e) => setFile(e.target.files && e.target.files[0] ? e.target.files[0] : null) })),
          h('div', { className: 'gdp-row' },
            h('span', { className: 'gdp-hint', style: { marginTop: 0 } }, '演示节奏'),
            h('span', { className: 'gdp-seg' }, Object.keys(PACE).map((p) => h('button', { key: p, className: p === pace ? 'on' : '', onClick: () => setPace(p) }, p))),
            h('span', { style: { flex: 1 } }),
            h('button', { className: 'gdp-btn', disabled: running, onClick: () => start(true), 'data-testid': 'gdp-demo' }, '示例数据演示'),
            h('button', { className: 'gdp-btn primary', disabled: running || !file, onClick: () => start(false) }, '开始治理')),
          h('div', { className: 'gdp-hint' }, '示例数据为程序生成的虚构病历，含故意注入的缺陷。 ', h('a', { href: '#', onClick: (e) => { e.preventDefault(); void toggleSample(); } }, sample ? '收起示例 CSV' : '查看示例 CSV')),
          sample ? h('pre', { className: 'gdp-mono' }, sample) : null,
          error ? h('div', { className: 'gdp-err' }, error) : null),
        h('div', { className: 'gdp-card' },
          h('div', { className: 'gdp-row', style: { marginTop: 0 } },
            h('span', { className: 'gdp-mono' }, result ? `${result.file} · ${result.run}` : '还没有运行'),
            h('span', { style: { flex: 1 } }),
            finished ? h('span', { className: 'gdp-badge', 'data-testid': 'gdp-done' }, '治理完成') : null),
          h('div', { className: `gdp-pipe${result && !finished ? '' : ' still'}` }),
          flow,
          finished ? h('div', { className: 'gdp-bins' },
            h('span', { className: 'gdp-bin', style: { background: '#5b6577' } }, `重复 ${kpi.duplicates}`),
            h('span', { className: 'gdp-bin', style: { background: '#d64545' } }, `隔离区 ${kpi.quarantined}`)) : null,
          finished ? h('div', { className: 'gdp-kpis', 'data-testid': 'gdp-kpis' }, [['采集记录', kpi.collected], ['去重', kpi.duplicates], ['隔离', kpi.quarantined], ['合格入库', kpi.loaded], ['质量评分', kpi.quality, 'good'], ['总耗时', `${kpi.ms} ms`]].map(([k, v, c]) => h('div', { key: k, className: 'gdp-kpi' }, h('div', { className: 'k' }, k), h('div', { className: `v ${c || ''}` }, String(v))))) : null,
          finished ? h('div', { className: 'gdp-tabs' }, tabs.map(([k, n]) => h('button', { key: k, className: k === tab ? 'on' : '', onClick: () => setTab(k) }, n))) : null,
          detail));
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          title: () => TITLE,
          guide: [{ id: 'open', order: 40, title: () => TITLE, description: () => 'CSV 病历数据 8 阶段治理（Python 后端）', icon: Icon }],
        }), 'guling-demo-pipeline: tab type');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID }, Panel)), 'guling-demo-pipeline: tab body');
      },
    };
  },
});
