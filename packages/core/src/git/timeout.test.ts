import { describe, expect, it } from 'vitest';
import { DEFAULT_GIT_READ_TIMEOUT_MS, gitReadTimeoutMs } from './timeout.js';

describe('gitReadTimeoutMs', () => {
  it('uses the default when the override is missing or unusable', () => {
    expect(DEFAULT_GIT_READ_TIMEOUT_MS).toBe(60_000);
    expect(gitReadTimeoutMs({})).toBe(DEFAULT_GIT_READ_TIMEOUT_MS);
    expect(gitReadTimeoutMs({ NEST_GIT_TIMEOUT_MS: 'soon' })).toBe(DEFAULT_GIT_READ_TIMEOUT_MS);
    expect(gitReadTimeoutMs({ NEST_GIT_TIMEOUT_MS: '0' })).toBe(DEFAULT_GIT_READ_TIMEOUT_MS);
    expect(gitReadTimeoutMs({ NEST_GIT_TIMEOUT_MS: '-5' })).toBe(DEFAULT_GIT_READ_TIMEOUT_MS);
  });

  it('takes a positive millisecond override', () => {
    expect(gitReadTimeoutMs({ NEST_GIT_TIMEOUT_MS: '120000' })).toBe(120_000);
    expect(gitReadTimeoutMs({ NEST_GIT_TIMEOUT_MS: ' 450.7 ' })).toBe(450);
  });
});
