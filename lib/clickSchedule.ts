/**
 * Click-schedule parsing for the htmlDom endpoint.
 *
 * A click schedule is an ordered list of clicks the renderer performs after
 * navigation; the endpoint captures one DOM block before any click and one
 * after each, so callers can extract from (and exclude) each state.
 */

/** One step of a click schedule: click `selector`, then wait `delayMs`. */
export interface ClickStep {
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
 * Entries without a usable `selector` are dropped. Returns `[]` for anything
 * that isn't a non-empty array, which selects the legacy single-DOM path.
 */
export function normalizeClickSchedule(raw: unknown): ClickStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => {
      const selector = typeof s?.selector === 'string' ? s.selector.trim() : '';
      const n = Number(s?.delayMs);
      return {
        selector,
        delayMs: Number.isFinite(n) && n >= 0 ? n : undefined,
      };
    })
    .filter((s) => s.selector !== '');
}
