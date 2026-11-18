// Spec 036: the preset types the session layer needs, free of service dependencies (no import cycles).
import type { Principal } from '../authz.ts';
import type { PresetLayer } from '../workspace.ts';

export interface PresetRoutes {
  orchestrator?: string;
  executor?: string;
}

export interface PresetContent {
  title: string;
  description: string;
  instructions: string;
  tools: string[];
  routes: PresetRoutes;
}

/** What session creation binds to (spec 036 AC6 / AC11). */
export interface PresetSessionPlan {
  kind: 'published' | 'draft';
  presetId?: string;
  revisionId?: string;
  draftId?: string;
  name?: string;
  revision?: number;
  content: PresetContent;
  layer: PresetLayer;
}

/** The session layer's view of presets (attached after construction, no cycle). */
export interface PresetSessionResolver {
  resolveForSession(p: Principal, spaceId: string, input: { preset?: string; presetDraftId?: string }): Promise<PresetSessionPlan | undefined>;
  /** Inside the activation transaction: `for share` re-check of a published preset (AC10 race). */
  assertActiveForShare(tenantId: string, presetId: string): Promise<void>;
  /** The layer a recovering session renders from (published revision or the author's draft); undefined when gone. */
  layerFor(s: { tenantId: string; memberId: string; presetRevisionId: string | null; presetDraftId: string | null }): Promise<PresetLayer | undefined>;
  /** Spec 040 AC15: layers of the space's active published presets (a personal instance's composition preset set). */
  activeLayers?(tenantId: string, spaceId: string): Promise<PresetLayer[]>;
  /** Routes of the space's active presets (part of the space profile's model list). */
  activeRoutes(tenantId: string, spaceId: string): Promise<string[]>;
  /** Inside the trial session's insert transaction: per-member lock + the 2-session limit (429 preset-trial-limit). */
  assertTrialCapacity(tenantId: string, memberId: string): Promise<void>;
  /** Recovery: the revision's preset was retired with endSessions. */
  endRequested(tenantId: string, revisionId: string): Promise<boolean>;
}
