// Spec 043: what the composition root provides to the authoring routes (see handlers/authoring.ts).
import type { AuthoringService, MarketService, PluginForkService } from '@guling/core';

export interface AuthoringApi {
  service: AuthoringService;
  /** Spec 053: "修改此插件" (absent: 503 `authoring-unavailable`). */
  fork?: PluginForkService;
  market: Pick<MarketService, 'reviewerCandidates' | 'authorVersions' | 'authorVersion' | 'authorVersionPackage'>;
}
