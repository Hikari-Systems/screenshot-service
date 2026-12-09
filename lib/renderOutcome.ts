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

// ---------------------------------------------------------------------------
// Why a DOM render that asked for a selector failed, as a distinct outcome
// rather than a bare 30s Playwright timeout. Kept free of hs.utils and
// Playwright so it can be unit tested on its own.
//
//   challenge      the page is a bot-challenge interstitial ("Just a moment…")
//   http_error     the main document came back >= 400 (429, 502, 504, …)
//   selector_timeout  a 2xx page whose waitForCss / filterCss never showed
//
// The first two are checked straight after navigation and fail fast (502)
// without waiting for the selector at all: a challenge or error page will
// never contain the list. Only a real page gets the selector wait, bounded by
// `screenshot:waitForCssTimeoutMs` (10s) instead of Playwright's 30s default.
// ---------------------------------------------------------------------------

export const DEFAULT_SELECTOR_TIMEOUT_MS = 10000;

export type RenderOutcome = 'challenge' | 'http_error' | 'selector_timeout';

const positiveMs = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0
    ? Math.round(n)
    : undefined;
};

/**
 * The timeout for a render's selector waits: the request's
 * `waitForCssTimeoutMs` if it is a positive number, else the configured
 * `screenshot:waitForCssTimeoutMs`, else 10000.
 */
export const resolveSelectorTimeoutMs = (
  requested: unknown,
  configured: unknown,
): number =>
  positiveMs(requested) ??
  positiveMs(configured) ??
  DEFAULT_SELECTOR_TIMEOUT_MS;

/** Titles of bot-challenge / block interstitials. */
export const CHALLENGE_TITLE =
  /just a moment|attention required|access denied|are you a robot|captcha/i;

export const isChallengeTitle = (title: string | undefined): boolean =>
  !!title && CHALLENGE_TITLE.test(title);

/**
 * A render that failed for a recognisable reason. `status` is the HTTP
 * status the service answers with; the message is the plain-text body, short
 * enough for a caller (rss-converter) to pass on as the reason.
 */
export class RenderOutcomeError extends Error {
  constructor(
    readonly outcome: RenderOutcome,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RenderOutcomeError';
  }
}

/**
 * What the page is, judged from its main document status and title right after
 * navigation: a challenge, an upstream HTTP error, or undefined for a page
 * worth waiting on. A challenge wins over the status (Cloudflare serves its
 * interstitial as a 403). An unknown status (goto never got a response) is
 * not an error by itself.
 */
export const classifyPage = (
  status: number | undefined,
  title: string | undefined,
): RenderOutcomeError | undefined => {
  if (isChallengeTitle(title)) {
    const what = [status, title ? `'${title.slice(0, 80)}'` : '']
      .filter(Boolean)
      .join(' ');
    return new RenderOutcomeError(
      'challenge',
      `blocked by challenge page (${what})`,
      502,
    );
  }
  if (status !== undefined && status >= 400) {
    return new RenderOutcomeError('http_error', `upstream HTTP ${status}`, 502);
  }
  return undefined;
};

export const selectorTimeoutError = (
  option: 'waitForCss' | 'filterCss',
  selector: string,
  timeoutMs: number,
): RenderOutcomeError =>
  new RenderOutcomeError(
    'selector_timeout',
    option === 'waitForCss'
      ? `waitForCss '${selector}' not visible after ${timeoutMs}ms`
      : `filterCss '${selector}' not found after ${timeoutMs}ms`,
    500,
  );

const isTimeout = (e: any): boolean =>
  e?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(`${e?.message}`);

/** Run a selector wait, turning a Playwright timeout into a selector_timeout. */
export const withSelectorTimeout = async <T>(
  option: 'waitForCss' | 'filterCss',
  selector: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (isTimeout(e)) throw selectorTimeoutError(option, selector, timeoutMs);
    throw e;
  }
};

/** Coarse failure class, so failed renders can be grouped in queries. */
export const errorType = (err: any): string => {
  const msg = `${err?.message || ''}`;
  if (/ENOSPC|No space left/i.test(msg)) return 'no_space';
  if (/strict mode violation/i.test(msg)) return 'selector_multiple';
  // challenge / http_error / selector_timeout (lib/renderOutcome.ts).
  if (err?.name === 'RenderOutcomeError' && err.outcome) return err.outcome;
  if (err?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(msg))
    return 'timeout';
  if (/Failed to launch|browserType\.launch|spawn .* EAGAIN/i.test(msg))
    return 'launch';
  if (/net::ERR_/i.test(msg)) return 'navigation';
  return err?.name || 'error';
};
