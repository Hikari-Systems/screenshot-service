/*
 * Copyright 2025-2026 Hikari Systems
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  DEFAULT_SELECTOR_TIMEOUT_MS,
  errorType,
  RenderOutcomeError,
  classifyPage,
  resolveSelectorTimeoutMs,
  withSelectorTimeout,
} from '../lib/renderOutcome';


describe('resolveSelectorTimeoutMs', () => {
  it('defaults to 10s', () => {
    expect(resolveSelectorTimeoutMs(undefined, undefined)).toBe(10000);
    expect(DEFAULT_SELECTOR_TIMEOUT_MS).toBe(10000);
  });
  it('uses the configured value when the request has none', () => {
    expect(resolveSelectorTimeoutMs(undefined, 5000)).toBe(5000);
    // env overrides arrive as strings
    expect(resolveSelectorTimeoutMs(undefined, '7000')).toBe(7000);
  });
  it('lets the request override the config', () => {
    expect(resolveSelectorTimeoutMs(2500, 5000)).toBe(2500);
    expect(resolveSelectorTimeoutMs('3000', 5000)).toBe(3000);
  });
  it('ignores non-positive or junk values', () => {
    expect(resolveSelectorTimeoutMs(0, 5000)).toBe(5000);
    expect(resolveSelectorTimeoutMs(-1, undefined)).toBe(10000);
    expect(resolveSelectorTimeoutMs('abc', 'x')).toBe(10000);
    expect(resolveSelectorTimeoutMs(null, '')).toBe(10000);
    expect(resolveSelectorTimeoutMs(Infinity, 4000)).toBe(4000);
  });
});

describe('classifyPage', () => {
  it('passes a 2xx page with a normal title', () => {
    expect(classifyPage(200, 'Press releases')).toBeUndefined();
    expect(classifyPage(undefined, 'Press releases')).toBeUndefined();
    expect(classifyPage(undefined, undefined)).toBeUndefined();
  });
  it('flags a Cloudflare challenge (403 + "Just a moment...")', () => {
    const r = classifyPage(403, 'Just a moment...');
    expect(r?.outcome).toBe('challenge');
    expect(r?.status).toBe(502);
    expect(r?.message).toBe(
      "blocked by challenge page (403 'Just a moment...')",
    );
  });
  it('flags a challenge title even on a 200', () => {
    expect(classifyPage(200, 'Attention Required! | Cloudflare')?.outcome).toBe(
      'challenge',
    );
  });
  it('flags upstream HTTP errors', () => {
    const r = classifyPage(429, 'Too Many Requests');
    expect(r?.outcome).toBe('http_error');
    expect(r?.message).toBe('upstream HTTP 429');
    expect(r?.status).toBe(502);
    expect(classifyPage(504, '')?.outcome).toBe('http_error');
  });
});

describe('withSelectorTimeout', () => {
  it('turns a Playwright timeout into a selector_timeout', async () => {
    const pwTimeout = Object.assign(
      new Error('page.waitForSelector: Timeout 10000ms exceeded.'),
      { name: 'TimeoutError' },
    );
    const err = await withSelectorTimeout('waitForCss', 'ul.x', 10000, () =>
      Promise.reject(pwTimeout),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(RenderOutcomeError);
    expect(err.outcome).toBe('selector_timeout');
    expect(err.status).toBe(500);
    expect(err.message).toBe("waitForCss 'ul.x' not visible after 10000ms");
    expect(errorType(err)).toBe('selector_timeout');
  });
  it('names filterCss for a filterCss timeout', async () => {
    const err = await withSelectorTimeout('filterCss', '#main', 4000, () =>
      Promise.reject(new Error('locator.evaluate: Timeout 4000ms exceeded.')),
    ).catch((e) => e);
    expect(err.message).toBe("filterCss '#main' not found after 4000ms");
  });
  it('passes other errors through unchanged', async () => {
    const strict = new Error('strict mode violation: resolved to 2 elements');
    const err = await withSelectorTimeout('filterCss', 'p', 4000, () =>
      Promise.reject(strict),
    ).catch((e) => e);
    expect(err).toBe(strict);
    expect(errorType(err)).toBe('selector_multiple');
  });
  it('returns the value on success', async () => {
    await expect(
      withSelectorTimeout('waitForCss', 'p', 1, () => Promise.resolve(42)),
    ).resolves.toBe(42);
  });
});

describe('errorType for page outcomes', () => {
  it('classifies challenge and http_error', () => {
    expect(errorType(classifyPage(403, 'Just a moment...'))).toBe('challenge');
    expect(errorType(classifyPage(502, 'Bad gateway'))).toBe('http_error');
  });
});
