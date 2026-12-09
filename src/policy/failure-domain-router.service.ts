// C301 Control C — Upstream failure-domain diversity & fixed quality-band routing.
//
// Default OFF (`MC_FAILURE_DOMAIN_ROUTER_ENABLED` must be explicitly `'true'`).
// Purely additive: zero impact on existing legacy paid paths or strict-chat single-send.

import { Injectable } from '@nestjs/common';

export const FAILURE_DOMAIN_ROUTER_ENV_VAR = 'MC_FAILURE_DOMAIN_ROUTER_ENABLED';

export type QualityBand = 'weak' | 'medium' | 'strong';

export type UpstreamErrorClass =
  | 'POLICY_REFUSAL'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'UPSTREAM_5XX'
  | 'NETWORK_ERROR'
  | 'QUOTA_EXCEEDED'
  | 'CIRCUIT_OPEN'
  | (string & {});

export type FailureDomainSelectionCode =
  'SELECTED' | 'LANE_DISABLED' | 'POLICY_REFUSAL' | 'PROVIDER_EXHAUSTED' | 'INVALID_BAND';

export interface FailureDomainCandidate {
  candidate_id: string;
  /**
   * Explicit upstream failure-domain identifier (normalized non-empty string).
   * Model/provider aliases sharing the same upstream failure domain MUST carry
   * the same `failure_domain_id` — aliases never imply failure-domain diversity.
   */
  failure_domain_id: string;
  quality_band: QualityBand;
  provider?: string;
  model_id?: string;
  priority?: number;
}

export interface FailureDomainRouterOptions {
  env?: NodeJS.ProcessEnv;
}

export interface FailureDomainSelectionResult {
  selected: boolean;
  allow_fallback: boolean;
  code: FailureDomainSelectionCode;
  http_status: 200 | 400 | 403 | 503;
  reason: string;
  candidate?: FailureDomainCandidate;
  normalized_failure_domain_id?: string;
  skipped_same_domain_count?: number;
  skipped_other_band_count?: number;
}

const VALID_QUALITY_BANDS: ReadonlySet<QualityBand> = new Set(['weak', 'medium', 'strong']);

/**
 * Normalizes a failure-domain identifier into a canonical lowercase trimmed token.
 * Returns `null` for missing or blank values (fail-closed: never claims diversity).
 */
export function normalizeFailureDomainId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  return normalized;
}

function isPolicyRefusalError(errorClass: UpstreamErrorClass | null | undefined): boolean {
  if (typeof errorClass !== 'string') {
    return false;
  }
  return errorClass.trim().toUpperCase() === 'POLICY_REFUSAL';
}

@Injectable()
export class FailureDomainRouterService {
  /**
   * Default-off control gate. Returns `true` ONLY when
   * `MC_FAILURE_DOMAIN_ROUTER_ENABLED === 'true'`.
   */
  isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[FAILURE_DOMAIN_ROUTER_ENV_VAR] === 'true';
  }

  /**
   * Selects the next eligible candidate in the exact requested `quality_band`
   * whose normalized `failure_domain_id` has NOT yet been attempted.
   *
   * - Terminal `POLICY_REFUSAL` (HTTP 403) NEVER fails over (`allow_fallback: false`, `http_status: 403`).
   * - Same-domain aliases are skipped even if their `candidate_id` or `model_id` differs.
   * - Candidates from other quality bands are never substituted (strict band isolation).
   * - Returns `PROVIDER_EXHAUSTED` (HTTP 503) when no untried failure domain remains in-band.
   */
  selectNextCandidate(
    band: QualityBand,
    candidates: readonly FailureDomainCandidate[],
    attemptedDomains: ReadonlySet<string> | Iterable<string> = new Set<string>(),
    lastErrorClass?: UpstreamErrorClass | null,
    options: FailureDomainRouterOptions = {},
  ): FailureDomainSelectionResult {
    const env = options.env ?? process.env;
    if (!this.isEnabled(env)) {
      return {
        selected: false,
        allow_fallback: false,
        code: 'LANE_DISABLED',
        http_status: 503,
        reason: 'Failure-domain router is disabled by default.',
      };
    }

    if (!VALID_QUALITY_BANDS.has(band)) {
      return {
        selected: false,
        allow_fallback: false,
        code: 'INVALID_BAND',
        http_status: 400,
        reason: `Invalid quality band: expected 'weak', 'medium', or 'strong'.`,
      };
    }

    if (isPolicyRefusalError(lastErrorClass)) {
      return {
        selected: false,
        allow_fallback: false,
        code: 'POLICY_REFUSAL',
        http_status: 403,
        reason: 'Terminal POLICY_REFUSAL (403) forbids failover to another failure domain.',
      };
    }

    const attempted = new Set<string>();
    for (const domain of attemptedDomains) {
      const normalized = normalizeFailureDomainId(domain);
      if (normalized) {
        attempted.add(normalized);
      }
    }

    let skippedSameDomain = 0;
    let skippedOtherBand = 0;
    const eligible: Array<{ candidate: FailureDomainCandidate; domain: string; index: number }> =
      [];

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (!candidate || candidate.quality_band !== band) {
        skippedOtherBand += 1;
        continue;
      }

      const normalizedDomain = normalizeFailureDomainId(candidate.failure_domain_id);
      if (!normalizedDomain) {
        continue;
      }

      if (attempted.has(normalizedDomain)) {
        skippedSameDomain += 1;
        continue;
      }

      eligible.push({ candidate, domain: normalizedDomain, index });
    }

    if (eligible.length === 0) {
      return {
        selected: false,
        allow_fallback: false,
        code: 'PROVIDER_EXHAUSTED',
        http_status: 503,
        reason: `No eligible candidate remains in quality band '${band}' across untried failure domains.`,
        skipped_same_domain_count: skippedSameDomain,
        skipped_other_band_count: skippedOtherBand,
      };
    }

    eligible.sort((a, b) => {
      const prioA =
        typeof a.candidate.priority === 'number' && Number.isFinite(a.candidate.priority)
          ? a.candidate.priority
          : Number.MAX_SAFE_INTEGER;
      const prioB =
        typeof b.candidate.priority === 'number' && Number.isFinite(b.candidate.priority)
          ? b.candidate.priority
          : Number.MAX_SAFE_INTEGER;
      if (prioA !== prioB) {
        return prioA - prioB;
      }
      return a.index - b.index;
    });

    const chosen = eligible[0];
    return {
      selected: true,
      allow_fallback: true,
      code: 'SELECTED',
      http_status: 200,
      reason: `Selected candidate '${chosen.candidate.candidate_id}' in untried failure domain '${chosen.domain}' (band '${band}').`,
      candidate: chosen.candidate,
      normalized_failure_domain_id: chosen.domain,
      skipped_same_domain_count: skippedSameDomain,
      skipped_other_band_count: skippedOtherBand,
    };
  }
}
