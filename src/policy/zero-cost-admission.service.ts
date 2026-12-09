// C287 Control A + C293 — R1 evidence TTL, zero_cost_enforced admission,
// and free-tier data-privacy isolation.
//
// Default OFF (`MC_ZERO_COST_ADMISSION_ENABLED` must be explicitly `'true'`).
// Purely additive: zero impact on existing legacy paid paths.

import { Injectable } from '@nestjs/common';

export const ZERO_COST_ADMISSION_ENV_VAR = 'MC_ZERO_COST_ADMISSION_ENABLED';

export type DataPrivacyTag = 'no_provider_training' | 'provider_training_allowed';

export type PromptDataClassification = 'public' | 'synthetic' | 'internal' | 'restricted';

export type ZeroCostAdmissionCode =
  | 'ADMITTED'
  | 'LANE_DISABLED'
  | 'CANDIDATE_NOT_ADMITTED'
  | 'ZERO_COST_NOT_ENFORCED'
  | 'EVIDENCE_EXPIRED'
  | 'DATA_CLASSIFICATION_DENIED';

export interface ZeroCostTuple {
  account_id: string;
  model_id: string;
  endpoint: string;
}

export interface ZeroCostEvidence extends ZeroCostTuple {
  /** Unix epoch milliseconds when zero-cost enforcement was verified. */
  verified_at: number;
  /** Evidence validity duration in milliseconds (must be > 0). */
  ttl_ms: number;
  /**
   * Explicit proof that zero-cost is enforced at the billing/account boundary
   * (e.g., billing explicitly unlinked or hard zero-overage proof).
   * Catalog price === 0 or ':free' model-name suffix is NEVER sufficient proof.
   */
  zero_cost_enforced: boolean;
  /**
   * Explicit provider data-privacy posture for this tuple.
   * Omitted or unknown values fail closed (treated as provider_training_allowed).
   */
  data_privacy?: DataPrivacyTag;
  /** Optional informational catalog price; NEVER treated as zero-cost proof. */
  catalog_price?: number;
  /** Optional human-readable proof reference (never secrets). */
  proof_ref?: string;
}

export interface ZeroCostCandidateRecord {
  tuple: ZeroCostTuple;
  status: 'CANDIDATE_NOT_ADMITTED' | 'EVIDENCE_RECORDED';
  enabled: boolean;
  zero_cost_enforced: boolean;
  evidence: ZeroCostEvidence | null;
}

export interface ZeroCostAdmissionRequest extends ZeroCostTuple {
  /** Prompt data classification; omitted or unknown defaults to 'restricted'. */
  data_classification?: PromptDataClassification | string;
}

export interface ZeroCostAdmissionDecision {
  admitted: boolean;
  code: ZeroCostAdmissionCode;
  reason: string;
  effective_classification?: PromptDataClassification;
  expires_at?: number;
}

export interface ZeroCostEvaluateOptions {
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}

const KNOWN_CLASSIFICATIONS: ReadonlySet<PromptDataClassification> = new Set([
  'public',
  'synthetic',
  'internal',
  'restricted',
]);

const TRAINING_SAFE_CLASSIFICATIONS: ReadonlySet<PromptDataClassification> = new Set([
  'public',
  'synthetic',
]);

function normalizeClassification(value: string | undefined | null): PromptDataClassification {
  if (typeof value === 'string' && KNOWN_CLASSIFICATIONS.has(value as PromptDataClassification)) {
    return value as PromptDataClassification;
  }
  // Fail-closed: unknown or omitted prompt classification defaults to 'restricted'.
  return 'restricted';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function tupleKey(tuple: ZeroCostTuple): string | null {
  if (
    !isNonEmptyString(tuple.account_id) ||
    !isNonEmptyString(tuple.model_id) ||
    !isNonEmptyString(tuple.endpoint)
  ) {
    return null;
  }
  return `${tuple.account_id}\u0000${tuple.model_id}\u0000${tuple.endpoint}`;
}

@Injectable()
export class ZeroCostAdmissionService {
  private readonly candidates = new Map<string, ZeroCostCandidateRecord>();

  /**
   * Default-off lane gate. Returns `true` ONLY when
   * `MC_ZERO_COST_ADMISSION_ENABLED === 'true'`.
   */
  isLaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[ZERO_COST_ADMISSION_ENV_VAR] === 'true';
  }

  /**
   * Register a newly discovered or free-tier candidate.
   * Always starts in `CANDIDATE_NOT_ADMITTED` with `enabled: false` and
   * `zero_cost_enforced: false` regardless of catalog price or ':free' suffix.
   */
  registerCandidate(tuple: ZeroCostTuple): ZeroCostCandidateRecord {
    const key = tupleKey(tuple);
    if (!key) {
      throw new Error(
        'Zero-cost candidate tuple requires non-empty account_id, model_id, and endpoint',
      );
    }
    const record: ZeroCostCandidateRecord = {
      tuple: {
        account_id: tuple.account_id,
        model_id: tuple.model_id,
        endpoint: tuple.endpoint,
      },
      status: 'CANDIDATE_NOT_ADMITTED',
      enabled: false,
      zero_cost_enforced: false,
      evidence: null,
    };
    this.candidates.set(key, record);
    return { ...record, tuple: { ...record.tuple } };
  }

  /**
   * Inspect the current stored state for an exact `(account_id, model_id, endpoint)` tuple.
   * Returns a default non-admitted record if unseen.
   */
  getCandidate(tuple: ZeroCostTuple): ZeroCostCandidateRecord {
    const key = tupleKey(tuple);
    const existing = key ? this.candidates.get(key) : undefined;
    if (!existing) {
      return {
        tuple: {
          account_id: tuple.account_id,
          model_id: tuple.model_id,
          endpoint: tuple.endpoint,
        },
        status: 'CANDIDATE_NOT_ADMITTED',
        enabled: false,
        zero_cost_enforced: false,
        evidence: null,
      };
    }
    return {
      ...existing,
      tuple: { ...existing.tuple },
      evidence: existing.evidence ? { ...existing.evidence } : null,
    };
  }

  /**
   * Record verification evidence for an exact `(account_id, model_id, endpoint)` tuple.
   * Recording evidence does not bypass runtime TTL, zero-cost, or privacy checks.
   */
  recordEvidence(evidence: ZeroCostEvidence): ZeroCostCandidateRecord {
    const key = tupleKey(evidence);
    if (!key) {
      throw new Error('Zero-cost evidence requires non-empty account_id, model_id, and endpoint');
    }
    const zeroCostEnforced = evidence.zero_cost_enforced === true;
    const record: ZeroCostCandidateRecord = {
      tuple: {
        account_id: evidence.account_id,
        model_id: evidence.model_id,
        endpoint: evidence.endpoint,
      },
      status: 'EVIDENCE_RECORDED',
      enabled: zeroCostEnforced,
      zero_cost_enforced: zeroCostEnforced,
      evidence: { ...evidence },
    };
    this.candidates.set(key, record);
    return {
      ...record,
      tuple: { ...record.tuple },
      evidence: record.evidence ? { ...record.evidence } : null,
    };
  }

  /**
   * Evaluate admission for an exact `(account_id, model_id, endpoint)` tuple
   * and prompt data classification. Strictly fail-closed on every gate.
   */
  evaluate(
    request: ZeroCostAdmissionRequest,
    options: ZeroCostEvaluateOptions = {},
  ): ZeroCostAdmissionDecision {
    const env = options.env ?? process.env;
    if (!this.isLaneEnabled(env)) {
      return {
        admitted: false,
        code: 'LANE_DISABLED',
        reason: 'Zero-cost admission lane is disabled by default.',
      };
    }

    const key = tupleKey(request);
    if (!key) {
      return {
        admitted: false,
        code: 'CANDIDATE_NOT_ADMITTED',
        reason: 'Incomplete (account_id, model_id, endpoint) tuple; candidate is not admitted.',
      };
    }

    const record = this.candidates.get(key);
    if (!record || !record.evidence) {
      return {
        admitted: false,
        code: 'CANDIDATE_NOT_ADMITTED',
        reason:
          'No admission evidence recorded for this exact (account_id, model_id, endpoint) tuple.',
      };
    }

    const evidence = record.evidence;

    // Catalog price === 0 or ':free' suffix is NEVER proof of zero-cost enforcement.
    if (evidence.zero_cost_enforced !== true) {
      return {
        admitted: false,
        code: 'ZERO_COST_NOT_ENFORCED',
        reason:
          'Candidate lacks explicit zero_cost_enforced proof (catalog price=0 or :free suffix is insufficient).',
      };
    }

    const nowMs = options.nowMs ?? Date.now();
    const verifiedAt = evidence.verified_at;
    const ttlMs = evidence.ttl_ms;
    const expiresAt = verifiedAt + ttlMs;

    if (
      !Number.isFinite(nowMs) ||
      !Number.isFinite(verifiedAt) ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      expiresAt <= nowMs
    ) {
      return {
        admitted: false,
        code: 'EVIDENCE_EXPIRED',
        reason: 'Zero-cost verification evidence is expired or invalid (fail-closed).',
        expires_at: Number.isFinite(expiresAt) ? expiresAt : undefined,
      };
    }

    const effectiveClassification = normalizeClassification(request.data_classification);
    const privacyPosture = evidence.data_privacy;

    // C293 fail-closed privacy gate: only explicit 'no_provider_training' may receive
    // internal or restricted data. 'provider_training_allowed' or omitted/unknown tags
    // allow ONLY explicitly 'public' or 'synthetic' prompts.
    if (
      privacyPosture !== 'no_provider_training' &&
      !TRAINING_SAFE_CLASSIFICATIONS.has(effectiveClassification)
    ) {
      return {
        admitted: false,
        code: 'DATA_CLASSIFICATION_DENIED',
        reason:
          `Prompt classification '${effectiveClassification}' is denied because endpoint data_privacy ` +
          `is '${privacyPosture ?? 'unknown'}' (only 'public' or 'synthetic' prompts are permitted).`,
        effective_classification: effectiveClassification,
        expires_at: expiresAt,
      };
    }

    return {
      admitted: true,
      code: 'ADMITTED',
      reason: 'Tuple admitted under fresh zero_cost_enforced evidence and data_privacy policy.',
      effective_classification: effectiveClassification,
      expires_at: expiresAt,
    };
  }
}
