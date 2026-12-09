// C301 Control C — Upstream failure-domain diversity & fixed quality-band router unit tests.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  FailureDomainRouterService,
  FAILURE_DOMAIN_ROUTER_ENV_VAR,
  normalizeFailureDomainId,
  type FailureDomainCandidate,
} from './failure-domain-router.service';

const ENABLED_ENV: NodeJS.ProcessEnv = { [FAILURE_DOMAIN_ROUTER_ENV_VAR]: 'true' };

const CANDIDATES: FailureDomainCandidate[] = [
  {
    candidate_id: 'cand-google-primary',
    provider: 'google',
    model_id: 'gemini-2.5-flash',
    failure_domain_id: 'Google-AI-Studio',
    quality_band: 'medium',
    priority: 1,
  },
  {
    candidate_id: 'cand-openrouter-google-alias',
    provider: 'openrouter',
    model_id: 'google/gemini-2.5-flash:free',
    // Alias over the exact same upstream failure domain (different casing/whitespace)
    failure_domain_id: '  google-ai-studio  ',
    quality_band: 'medium',
    priority: 2,
  },
  {
    candidate_id: 'cand-groq-medium',
    provider: 'groq',
    model_id: 'llama-3.3-70b-versatile',
    failure_domain_id: 'groq-cloud',
    quality_band: 'medium',
    priority: 3,
  },
  {
    candidate_id: 'cand-cerebras-weak',
    provider: 'cerebras',
    model_id: 'llama-3.1-8b',
    failure_domain_id: 'cerebras-inference',
    quality_band: 'weak',
    priority: 1,
  },
  {
    candidate_id: 'cand-anthropic-strong',
    provider: 'anthropic',
    model_id: 'claude-sonnet-4',
    failure_domain_id: 'anthropic-us',
    quality_band: 'strong',
    priority: 1,
  },
];

describe('FailureDomainRouterService (C301 Control C)', () => {
  let router: FailureDomainRouterService;

  beforeEach(() => {
    router = new FailureDomainRouterService();
  });

  it('defaults to OFF and refuses selection with LANE_DISABLED unless explicitly enabled', () => {
    expect(router.isEnabled({})).toBe(false);
    expect(router.isEnabled({ [FAILURE_DOMAIN_ROUTER_ENV_VAR]: 'false' })).toBe(false);
    expect(router.isEnabled(ENABLED_ENV)).toBe(true);

    const result = router.selectNextCandidate('medium', CANDIDATES, new Set(), 'RATE_LIMIT', {
      env: {},
    });
    expect(result.selected).toBe(false);
    expect(result.allow_fallback).toBe(false);
    expect(result.code).toBe('LANE_DISABLED');
    expect(result.http_status).toBe(503);
  });

  it('normalizes failure_domain_id and rejects blank/non-string identifiers', () => {
    expect(normalizeFailureDomainId('  Google-AI-Studio ')).toBe('google-ai-studio');
    expect(normalizeFailureDomainId('   ')).toBeNull();
    expect(normalizeFailureDomainId('')).toBeNull();
    expect(normalizeFailureDomainId(null)).toBeNull();
  });

  it('fails over to a distinct failure domain and skips same-domain aliases', () => {
    const res = router.selectNextCandidate(
      'medium',
      CANDIDATES,
      new Set(['google-ai-studio']),
      'RATE_LIMIT',
      { env: ENABLED_ENV },
    );
    expect(res.selected).toBe(true);
    expect(res.allow_fallback).toBe(true);
    expect(res.code).toBe('SELECTED');
    expect(res.http_status).toBe(200);
    expect(res.candidate?.candidate_id).toBe('cand-groq-medium');
    expect(res.normalized_failure_domain_id).toBe('groq-cloud');
    // Both cand-google-primary and cand-openrouter-google-alias share google-ai-studio
    expect(res.skipped_same_domain_count).toBe(2);
    expect(res.skipped_other_band_count).toBe(2);
  });

  it('enforces strict quality-band isolation (never crosses weak/medium/strong)', () => {
    // Exhaust all medium domains -> must NOT fall back to weak or strong candidates
    const exhaustedMedium = router.selectNextCandidate(
      'medium',
      CANDIDATES,
      new Set(['google-ai-studio', 'groq-cloud']),
      'UPSTREAM_5XX',
      { env: ENABLED_ENV },
    );
    expect(exhaustedMedium.selected).toBe(false);
    expect(exhaustedMedium.allow_fallback).toBe(false);
    expect(exhaustedMedium.code).toBe('PROVIDER_EXHAUSTED');
    expect(exhaustedMedium.http_status).toBe(503);
    expect(exhaustedMedium.skipped_other_band_count).toBe(2);

    // Weak band selects only weak candidate
    const weakRes = router.selectNextCandidate('weak', CANDIDATES, new Set(), 'TIMEOUT', {
      env: ENABLED_ENV,
    });
    expect(weakRes.selected).toBe(true);
    expect(weakRes.candidate?.candidate_id).toBe('cand-cerebras-weak');

    // Strong band selects only strong candidate
    const strongRes = router.selectNextCandidate('strong', CANDIDATES, new Set(), undefined, {
      env: ENABLED_ENV,
    });
    expect(strongRes.selected).toBe(true);
    expect(strongRes.candidate?.candidate_id).toBe('cand-anthropic-strong');
  });

  it('never fails over on terminal POLICY_REFUSAL (HTTP 403)', () => {
    const refused = router.selectNextCandidate(
      'medium',
      CANDIDATES,
      new Set(['google-ai-studio']),
      'POLICY_REFUSAL',
      { env: ENABLED_ENV },
    );
    expect(refused.selected).toBe(false);
    expect(refused.allow_fallback).toBe(false);
    expect(refused.code).toBe('POLICY_REFUSAL');
    expect(refused.http_status).toBe(403);
    expect(refused.candidate).toBeUndefined();
  });

  it('returns PROVIDER_EXHAUSTED (HTTP 503) when candidates lack valid failure_domain_id', () => {
    const invalidCandidates: FailureDomainCandidate[] = [
      {
        candidate_id: 'cand-missing-domain',
        failure_domain_id: '   ',
        quality_band: 'medium',
      },
    ];
    const res = router.selectNextCandidate(
      'medium',
      invalidCandidates,
      new Set(),
      'NETWORK_ERROR',
      { env: ENABLED_ENV },
    );
    expect(res.selected).toBe(false);
    expect(res.allow_fallback).toBe(false);
    expect(res.code).toBe('PROVIDER_EXHAUSTED');
    expect(res.http_status).toBe(503);
  });
});
