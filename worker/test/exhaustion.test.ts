import { describe, expect, it } from 'vitest';
import { classify, nextMidnightIn, nextUtcMidnight, retryAfterSec, revivePlan } from '../src/ai/exhaustion';
import { retryHint } from '../src/providers/ai';

describe('AI model exhaustion', () => {
  it('tells credits from quota/rate limits and ignores other errors', () => {
    expect(classify('400 {"type":"error","error":{"message":"Your credit balance is too low to access the Anthropic API"}}')).toBe('CREDITS');
    expect(classify('HTTP 429: You exceeded your current quota, please check your plan and billing details. (insufficient_quota)')).toBe('CREDITS');
    expect(classify('HTTP 429: Quota exceeded for metric generate_content_free_tier_requests (RESOURCE_EXHAUSTED) [retry-after 37s]')).toBe('QUOTA');
    expect(classify('HTTP 429: You exceeded your current quota, please check your plan and billing details.', 'gemini')).toBe('QUOTA');
    expect(classify('HTTP 429: You exceeded your current quota, please check your plan and billing details. https://ai.google.dev/gemini-api/docs/rate-limits')).toBe('QUOTA');
    expect(classify('HTTP 429: Rate limit reached for requests')).toBe('QUOTA');
    expect(classify('HTTP 403: You have used your 5 Free-plan trial requests. Free models such as "google/gemma-4-31b" need the Go plan.')).toBe('CREDITS');
    expect(classify('HTTP 401: invalid x-api-key')).toBeNull();
    expect(classify('reply JSON is incomplete (cut off?)')).toBeNull();
  });

  it('reads the provider retry time from the header or Gemini RetryInfo', () => {
    expect(retryHint('120')).toBe(' [retry-after 120s]');
    expect(retryHint(null, [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '36.5s' }])).toBe(' [retry-after 37s]');
    expect(retryHint(null, null)).toBe('');
    expect(retryAfterSec('HTTP 429: slow down [retry-after 37s]')).toBe(37);
    expect(retryAfterSec('HTTP 429: slow down')).toBeNull();
  });

  it('plans when each kind revives', () => {
    const now = new Date('2026-10-13T06:00:00Z');
    expect(revivePlan('BUDGET', '', 'anthropic', now).reviveAt?.toISOString()).toBe('2026-10-14T00:00:00.000Z');
    const credits = revivePlan('CREDITS', '', 'anthropic', now);
    expect(credits.reviveAt).toBeNull();
    expect(credits.nextCheck.toISOString()).toBe('2026-10-13T07:00:00.000Z');
    expect(revivePlan('QUOTA', 'x [retry-after 90s]', 'gemini', now).reviveAt?.toISOString()).toBe('2026-10-13T06:01:30.000Z');
    // Gemini daily quota: midnight US Pacific (PDT, UTC-7). 06:00 UTC is still 23:00 on the 12th there → 07:00 UTC on the 13th.
    expect(revivePlan('QUOTA', 'Quota exceeded for GenerateRequestsPerDayPerProjectPerModel', 'gemini', now).reviveAt?.toISOString()).toBe('2026-10-13T07:00:00.000Z');
    expect(revivePlan('QUOTA', 'HTTP 429: too many requests', 'openai_compatible', now).reviveAt?.toISOString()).toBe('2026-10-13T06:15:00.000Z');
  });

  it('computes midnights', () => {
    expect(nextUtcMidnight(new Date('2026-10-13T23:59:00Z')).toISOString()).toBe('2026-10-14T00:00:00.000Z');
    expect(nextMidnightIn('Asia/Kolkata', new Date('2026-10-13T06:00:00Z')).toISOString()).toBe('2026-10-13T18:30:00.000Z');
  });
});
