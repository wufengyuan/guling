// Spec 051: the narrow postMessage protocol between the workbench (Guling's origin) and a plugin frame
// (`/plugin-frame/index.html`, sandbox="allow-scripts": an opaque origin). The parent never trusts what a frame says
// about itself: the app is bound to the iframe element, and every message is parsed strictly here.

export const FRAME_URL = '/plugin-frame/index.html';
/** Request bodies a module may send (the server re-checks). */
export const FRAME_BODY_MAX = 16 * 1024 * 1024;
export const ICON_SVG_MAX = 20_000;

export type FrameView = { slot: 'tab'; kind: string; params?: unknown } | { slot: 'main'; id: string };

export interface GuideTile {
  /** The tab type's definition id and kind (what picking the tile opens). */
  defId: string;
  kind: string;
  entryId: string;
  order: number;
  title: string;
  description?: string;
  /** Static SVG markup of the entry's icon (shown only as an <img> data URL, never as markup). */
  iconSvg?: string;
}
export interface PanelEntry {
  id: string;
  label: string;
  order: number;
  iconSvg?: string;
}

export type ParentToFrame =
  | { t: 'init'; appId: string; source: string; view: FrameView | null }
  | { t: 'fetch-result'; id: number; ok: true; status: number; headers: [string, string][]; body: ArrayBuffer }
  | { t: 'fetch-result'; id: number; ok: false; error: string };

export type FrameToParent =
  | { t: 'ready' }
  | { t: 'registered'; guide: GuideTile[]; panels: PanelEntry[] }
  | { t: 'fetch'; id: number; method: string; path: string; headers: Record<string, string>; body: ArrayBuffer | null }
  | { t: 'open-tab'; kind: string; params?: unknown }
  | { t: 'failed'; message: string };

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PATH = /^\/(?!\/)[\x21-\x7e]{0,2046}$/;
const KIND = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
// Control, zero-width and bidi characters are exactly what this strips from plugin-supplied titles.
// oxlint-disable-next-line no-control-regex
const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max) : undefined);
const svg = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= ICON_SVG_MAX && /^<svg[\s>]/.test(v) ? v : undefined);
/** JSON-shaped params only (bounded): what a tab's `navigation.params` may carry. */
function jsonish(v: unknown, depth = 0): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true;
  if (depth > 6) return false;
  if (Array.isArray(v)) return v.length <= 100 && v.every((x) => jsonish(x, depth + 1));
  return isObj(v) && Object.keys(v).length <= 50 && Object.values(v).every((x) => jsonish(x, depth + 1));
}

/** Strict parse of a frame's message; anything else is ignored. */
export function parseFrameMessage(data: unknown): FrameToParent | undefined {
  if (!isObj(data) || typeof data.t !== 'string') return undefined;
  switch (data.t) {
    case 'ready':
      return { t: 'ready' };
    case 'failed':
      return { t: 'failed', message: text(data.message, 300) ?? '插件界面加载失败' };
    case 'open-tab': {
      if (typeof data.kind !== 'string' || !KIND.test(data.kind)) return undefined;
      if (data.params !== undefined && (!jsonish(data.params) || JSON.stringify(data.params).length > 8192)) return undefined;
      return { t: 'open-tab', kind: data.kind, ...(data.params === undefined ? {} : { params: data.params }) };
    }
    case 'registered': {
      if (!Array.isArray(data.guide) || !Array.isArray(data.panels)) return undefined;
      const guide: GuideTile[] = [];
      for (const g of data.guide.slice(0, 32)) {
        if (!isObj(g) || typeof g.kind !== 'string' || !KIND.test(g.kind) || typeof g.defId !== 'string' || typeof g.entryId !== 'string') continue;
        const title = text(g.title, 60);
        if (title === undefined || title === '') continue;
        const description = text(g.description, 200);
        const iconSvg = svg(g.iconSvg);
        guide.push({ defId: g.defId.slice(0, 214), kind: g.kind, entryId: g.entryId.slice(0, 128), order: typeof g.order === 'number' && Number.isFinite(g.order) ? g.order : 0, title, ...(description ? { description } : {}), ...(iconSvg ? { iconSvg } : {}) });
      }
      const panels: PanelEntry[] = [];
      for (const p of data.panels.slice(0, 16)) {
        if (!isObj(p) || typeof p.id !== 'string' || !KIND.test(p.id)) continue;
        const label = text(p.label, 60);
        if (label === undefined || label === '') continue;
        const iconSvg = svg(p.iconSvg);
        panels.push({ id: p.id, label, order: typeof p.order === 'number' && Number.isFinite(p.order) ? p.order : 0, ...(iconSvg ? { iconSvg } : {}) });
      }
      return { t: 'registered', guide, panels };
    }
    case 'fetch': {
      if (typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || typeof data.method !== 'string' || !METHODS.has(data.method) || typeof data.path !== 'string' || !PATH.test(data.path)) return undefined;
      if (!isObj(data.headers) || Object.keys(data.headers).length > 32) return undefined;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(data.headers)) if (typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(k) && v.length <= 1024) headers[k] = v;
      const body = data.body ?? null;
      if (body !== null && (!(body instanceof ArrayBuffer) || body.byteLength > FRAME_BODY_MAX)) return undefined;
      return { t: 'fetch', id: data.id, method: data.method, path: data.path, headers, body };
    }
    default:
      return undefined;
  }
}

/** A data URL for an icon's static SVG (rendered by <img>: no script, no external loads). */
export const svgDataUrl = (markup: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
