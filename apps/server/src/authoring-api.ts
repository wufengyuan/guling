// Spec 043: what the composition root provides to the authoring routes (see handlers/authoring.ts).
import type { AuthoringService, MarketService } from '@guling/core';

export interface AuthoringApi {
  service: AuthoringService;
  market: Pick<MarketService, 'reviewerCandidates' | 'authorVersions' | 'authorVersion'>;
}
