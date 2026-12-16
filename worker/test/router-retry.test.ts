import { describe, expect, it } from 'vitest';
import { noRetry } from '../src/ai/router';

describe('AI router retry policy', () => {
  it('skips models that are out of credits or past a daily limit, and retries per-minute rate limits', () => {
    expect(noRetry('HTTP 402: This request requires more credits')).toBe(true);
    expect(noRetry('HTTP 429: You exceeded your current quota, please check your plan and billing details. (insufficient_quota)')).toBe(true);
    expect(noRetry('HTTP 429: Rate limit exceeded: free-models-per-day')).toBe(true);
    expect(noRetry('HTTP 429: Quota exceeded for metric generate_content_free_tier_requests, limit: GenerateRequestsPerDayPerProjectPerModel (RESOURCE_EXHAUSTED)')).toBe(true);
    expect(noRetry('HTTP 429: Rate limit reached for requests per minute')).toBe(false);
    expect(noRetry('The operation was aborted due to timeout')).toBe(false);
  });
});
