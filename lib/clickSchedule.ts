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

/**
 * Click-schedule parsing for the htmlDom endpoint.
 *
 * A click schedule is an ordered list of actions the renderer performs after
 * navigation; the endpoint captures one DOM block before any action and one
 * after each, so callers can extract from (and exclude) each state.
 *
 * Each step is either a `click` (click `selector`) or a `scroll` (scroll the
 * page — or `selector` into view — to trigger infinite-scroll / lazy loading).
 * A schedule of several `scroll` steps progressively loads more content; the
 * caller harvests all blocks and dedupes.
 */

/** One step of a schedule. `action` defaults to `click`. */
export interface ClickStep {
  action: 'click' | 'scroll';
  // Required for `click`. For `scroll` it is optional: when present the element
  // is scrolled into view (for in-page scroll containers); when absent the
  // window is scrolled to the bottom.
  selector: string;
  delayMs?: number;
}

// A missing click target should not hang the whole request for Playwright's
// 30s locator default — fail fast and move on (the click is best-effort).
export const DEFAULT_CLICK_TIMEOUT_MS = 10000;
// Settle time after a click when a step omits delayMs.
export const DEFAULT_STEP_DELAY_MS = 1000;

/**
 * Coerce a request's `clickSchedule` into a clean `ClickStep[]`.
 *
 * Callers (e.g. the Rust rss-converter, whose config loader stringifies all
 * scalar leaves) may send `delayMs` as a string — `Number()` handles both.
 * `click` entries without a usable `selector` are dropped; `scroll` entries are
 * kept regardless (their selector is optional). Returns `[]` for anything that
 * isn't a non-empty array, which selects the legacy single-DOM path.
 */
export function normalizeClickSchedule(raw: unknown): ClickStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => {
      const action: ClickStep['action'] =
        s?.action === 'scroll' ? 'scroll' : 'click';
      const selector = typeof s?.selector === 'string' ? s.selector.trim() : '';
      const n = Number(s?.delayMs);
      return {
        action,
        selector,
        delayMs: Number.isFinite(n) && n >= 0 ? n : undefined,
      };
    })
    .filter((s) => s.action === 'scroll' || s.selector !== '');
}
