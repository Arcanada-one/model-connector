// C287 Control A + C293 — ZeroCostAdmissionService unit tests.
// Covers default-off lane gating, R1 evidence TTL boundary, zero_cost_enforced
// proof requirement, exact tuple isolation, and fail-closed data_privacy gate.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  ZeroCostAdmissionService,
  ZERO_COST_ADMISSION_ENV_VAR,
  MAX_EVIDENCE_TTL_MS,
  type ZeroCostEvidence,
  type ZeroCostTuple,
} from './zero-cost-admission.service';

const ENABLED_ENV: NodeJS.ProcessEnv = { [ZERO_COST_ADMISSION_ENV_VAR]: 'true' };
const BASE_TUPLE: ZeroCostTuple = {
  account_id: 'acct-free-01',
  model_id: 'gemini-2.5-flash:free',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta',
};

const NOW_MS = 1_700_000_100_000;
const VERIFIED_AT = 1_700_000_000_000;
const TTL_MS = 600_000; // expires at 1_700_000_600_000

function validEvidence(overrides: Partial<ZeroCostEvidence> = {}): ZeroCostEvidence {
  return {
    ...BASE_TUPLE,
    verified_at: VERIFIED_AT,
    ttl_ms: TTL_MS,
    zero_cost_enforced: true,
    data_privacy: 'provider_training_allowed',
    proof_ref: 'billing-unlinked-check',
    ...overrides,
  };
}

describe('ZeroCostAdmissionService (C287 Control A + C293)', () => {
  let service: ZeroCostAdmissionService;

  beforeEach(() => {
    service = new ZeroCostAdmissionService();
  });

  describe('default-off lane gating', () => {
    it('isLaneEnabled() defaults to false when env var is absent or not exact "true"', () => {
      expect(service.isLaneEnabled({})).toBe(false);
      expect(service.isLaneEnabled({ [ZERO_COST_ADMISSION_ENV_VAR]: 'false' })).toBe(false);
      expect(service.isLaneEnabled({ [ZERO_COST_ADMISSION_ENV_VAR]: '1' })).toBe(false);
      expect(service.isLaneEnabled({ [ZERO_COST_ADMISSION_ENV_VAR]: 'TRUE' })).toBe(false);
      expect(service.isLaneEnabled(ENABLED_ENV)).toBe(true);
    });

    it('denies evaluation with LANE_DISABLED when lane is off even with valid evidence', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'no_provider_training' }));
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: {} },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('LANE_DISABLED');
    });
  });

  describe('initial candidate state', () => {
    it('newly registered free-tier candidate starts CANDIDATE_NOT_ADMITTED (enabled: false, zero_cost_enforced: false)', () => {
      const record = service.registerCandidate(BASE_TUPLE);
      expect(record.status).toBe('CANDIDATE_NOT_ADMITTED');
      expect(record.enabled).toBe(false);
      expect(record.zero_cost_enforced).toBe(false);
      expect(record.evidence).toBeNull();

      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('CANDIDATE_NOT_ADMITTED');
    });
  });

  describe('fresh valid evidence admission', () => {
    it('admits public prompt with fresh valid (account_id, model_id, endpoint) evidence and zero_cost_enforced: true', () => {
      service.recordEvidence(validEvidence());
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(true);
      expect(decision.code).toBe('ADMITTED');
      expect(decision.effective_classification).toBe('public');
      expect(decision.expires_at).toBe(VERIFIED_AT + TTL_MS);
    });

    it('admits synthetic prompt under provider_training_allowed', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'provider_training_allowed' }));
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'synthetic' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(true);
      expect(decision.code).toBe('ADMITTED');
    });

    it('admits internal and restricted prompts when data_privacy is explicitly no_provider_training', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'no_provider_training' }));
      for (const classification of ['internal', 'restricted'] as const) {
        const decision = service.evaluate(
          { ...BASE_TUPLE, data_classification: classification },
          { nowMs: NOW_MS, env: ENABLED_ENV },
        );
        expect(decision.admitted).toBe(true);
        expect(decision.code).toBe('ADMITTED');
      }
    });
  });

  describe('TTL freshness enforcement (fail-closed)', () => {
    it('refuses with EVIDENCE_EXPIRED when nowMs is past expiresAt', () => {
      service.recordEvidence(validEvidence());
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: VERIFIED_AT + TTL_MS + 1, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('EVIDENCE_EXPIRED');
    });

    it('refuses at exact equality boundary (verified_at + ttl_ms === nowMs)', () => {
      service.recordEvidence(validEvidence());
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: VERIFIED_AT + TTL_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('EVIDENCE_EXPIRED');
    });

    it('admits 1ms before expiry boundary (verified_at + ttl_ms > nowMs)', () => {
      service.recordEvidence(validEvidence());
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: VERIFIED_AT + TTL_MS - 1, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(true);
      expect(decision.code).toBe('ADMITTED');
    });

    it('refuses with EVIDENCE_EXPIRED when ttl_ms <= 0', () => {
      service.recordEvidence(validEvidence({ ttl_ms: 0 }));
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: VERIFIED_AT - 1, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('EVIDENCE_EXPIRED');
    });
  });

  describe('zero_cost_enforced proof enforcement', () => {
    it('refuses with ZERO_COST_NOT_ENFORCED when zero_cost_enforced is false even if catalog_price === 0 and :free suffix', () => {
      service.recordEvidence(
        validEvidence({
          model_id: 'openrouter/some-model:free',
          catalog_price: 0,
          zero_cost_enforced: false,
        }),
      );
      const decision = service.evaluate(
        {
          ...BASE_TUPLE,
          model_id: 'openrouter/some-model:free',
          data_classification: 'public',
        },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('ZERO_COST_NOT_ENFORCED');
    });

    it('refuses with ZERO_COST_NOT_ENFORCED when zero_cost_enforced is missing/undefined at runtime', () => {
      const malformed = {
        ...validEvidence({ catalog_price: 0 }),
        zero_cost_enforced: undefined as unknown as boolean,
      };
      service.recordEvidence(malformed);
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('ZERO_COST_NOT_ENFORCED');
    });
  });

  describe('strict (account_id, model_id, endpoint) tuple isolation', () => {
    it('does not inherit admission across different account_id, model_id, or endpoint', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'no_provider_training' }));

      const variants: ZeroCostTuple[] = [
        { ...BASE_TUPLE, account_id: 'acct-other-02' },
        { ...BASE_TUPLE, model_id: 'gemini-2.5-pro:free' },
        { ...BASE_TUPLE, endpoint: 'https://aiplatform.googleapis.com/v1' },
      ];

      for (const variant of variants) {
        const decision = service.evaluate(
          { ...variant, data_classification: 'public' },
          { nowMs: NOW_MS, env: ENABLED_ENV },
        );
        expect(decision.admitted).toBe(false);
        expect(decision.code).toBe('CANDIDATE_NOT_ADMITTED');
      }
    });
  });

  describe('C293 fail-closed data_privacy gate', () => {
    it('denies internal, restricted, unknown, and omitted classifications when data_privacy is provider_training_allowed', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'provider_training_allowed' }));

      for (const classification of ['internal', 'restricted', 'confidential', undefined]) {
        const decision = service.evaluate(
          { ...BASE_TUPLE, data_classification: classification },
          { nowMs: NOW_MS, env: ENABLED_ENV },
        );
        expect(decision.admitted).toBe(false);
        expect(decision.code).toBe('DATA_CLASSIFICATION_DENIED');
      }
    });

    it('denies internal, restricted, and unknown classifications when data_privacy tag is omitted', () => {
      service.recordEvidence(validEvidence({ data_privacy: undefined }));

      for (const classification of ['internal', 'restricted', 'unknown-level', undefined]) {
        const decision = service.evaluate(
          { ...BASE_TUPLE, data_classification: classification },
          { nowMs: NOW_MS, env: ENABLED_ENV },
        );
        expect(decision.admitted).toBe(false);
        expect(decision.code).toBe('DATA_CLASSIFICATION_DENIED');
      }

      // Explicitly public prompt is still allowed when zero_cost_enforced + fresh TTL hold.
      const publicDecision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(publicDecision.admitted).toBe(true);
      expect(publicDecision.code).toBe('ADMITTED');
    });
  });

  describe('C299 Control A hardenings', () => {
    it('rejects future-dated verified_at > nowMs with INVALID_EVIDENCE_TIMESTAMP', () => {
      service.recordEvidence(validEvidence({ verified_at: NOW_MS + 1 }));
      const decision = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(false);
      expect(decision.code).toBe('INVALID_EVIDENCE_TIMESTAMP');
    });

    it('rejects ttl_ms > 86_400_000 (24h cap) with TTL_EXCEEDS_MAX and permits exact 86_400_000', () => {
      service.recordEvidence(validEvidence({ ttl_ms: MAX_EVIDENCE_TTL_MS + 1 }));
      const overCap = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(overCap.admitted).toBe(false);
      expect(overCap.code).toBe('TTL_EXCEEDS_MAX');

      service.recordEvidence(validEvidence({ ttl_ms: MAX_EVIDENCE_TTL_MS }));
      const atCap = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'public' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(atCap.admitted).toBe(true);
      expect(atCap.code).toBe('ADMITTED');
    });

    it('revokeEvidence(tuple) immediately denies subsequent evaluations with CANDIDATE_NOT_ADMITTED', () => {
      service.recordEvidence(validEvidence({ data_privacy: 'no_provider_training' }));
      const before = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'internal' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(before.admitted).toBe(true);

      expect(service.revokeEvidence(BASE_TUPLE)).toBe(true);
      expect(service.revokeEvidence(BASE_TUPLE)).toBe(false);

      const after = service.evaluate(
        { ...BASE_TUPLE, data_classification: 'internal' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(after.admitted).toBe(false);
      expect(after.code).toBe('CANDIDATE_NOT_ADMITTED');

      const record = service.getCandidate(BASE_TUPLE);
      expect(record.status).toBe('CANDIDATE_NOT_ADMITTED');
      expect(record.enabled).toBe(false);
      expect(record.zero_cost_enforced).toBe(false);
      expect(record.evidence).toBeNull();
    });

    it('trims whitespace-padded tuple fields and classification/privacy strings consistently', () => {
      service.recordEvidence(
        validEvidence({
          account_id: `  ${BASE_TUPLE.account_id}\t`,
          model_id: `\n${BASE_TUPLE.model_id}  `,
          endpoint: `  ${BASE_TUPLE.endpoint}  `,
          data_privacy: '  no_provider_training  ' as ZeroCostEvidence['data_privacy'],
        }),
      );

      const record = service.getCandidate(BASE_TUPLE);
      expect(record.tuple).toEqual(BASE_TUPLE);
      expect(record.evidence?.data_privacy).toBe('no_provider_training');

      const decision = service.evaluate(
        {
          account_id: ` ${BASE_TUPLE.account_id} `,
          model_id: ` ${BASE_TUPLE.model_id} `,
          endpoint: ` ${BASE_TUPLE.endpoint} `,
          data_classification: '  internal  ',
        },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(decision.admitted).toBe(true);
      expect(decision.code).toBe('ADMITTED');
      expect(decision.effective_classification).toBe('internal');

      expect(
        service.revokeEvidence({
          account_id: `\t${BASE_TUPLE.account_id} `,
          model_id: `${BASE_TUPLE.model_id}\n`,
          endpoint: ` ${BASE_TUPLE.endpoint}`,
        }),
      ).toBe(true);

      const postRevoke = service.evaluate(
        { ...BASE_TUPLE, data_classification: ' public ' },
        { nowMs: NOW_MS, env: ENABLED_ENV },
      );
      expect(postRevoke.admitted).toBe(false);
      expect(postRevoke.code).toBe('CANDIDATE_NOT_ADMITTED');
    });
  });
});
