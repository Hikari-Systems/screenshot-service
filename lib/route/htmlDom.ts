import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { Page } from 'playwright';
import { createPage, launchBrowser, throttleHost } from '../browser';
import {
  ClickStep,
  DEFAULT_CLICK_TIMEOUT_MS,
  DEFAULT_STEP_DELAY_MS,
  normalizeClickSchedule,
} from '../clickSchedule';

const log = logging('routes:htmlDom');

const router = express.Router();

router.post(
  '/url',
  express.json(),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const { url, waitForCss, filterCss, waitUntil, timeoutMs, clickSchedule } =
      req.body as {
        url: string;
        waitForCss?: string;
        filterCss?: string;
        // Playwright navigation wait strategy. Defaults to 'networkidle' for
        // backward compatibility, but callers can pass 'domcontentloaded'/'load'
        // for pages whose background traffic never lets the network go idle.
        waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
        timeoutMs?: number;
        // Optional sequence of actions (`click` or `scroll`). When present, the
        // endpoint returns one DOM block per state — the initial page plus one
        // after each action — as JSON `{ doms: [...] }`, so callers can extract
        // from (and exclude) each step independently (cookie consent, "Load
        // more", "Next page", ad interstitials, and infinite-scroll via one or
        // more `scroll` steps). Absent → the legacy single text/html response.
        clickSchedule?: unknown;
      };

    const goWaitUntil = waitUntil || 'networkidle';
    const steps = normalizeClickSchedule(clickSchedule);

    log.debug(
      `HTML DOM request for url: ${url} filterCss: ${filterCss} waitForCss: ${waitForCss} waitUntil: ${goWaitUntil} clicks: ${steps.length}`,
    );

    try {
      await throttleHost(url);
      const browser = await launchBrowser();
      const { page } = await createPage(browser);
      try {
        await page.goto(url, {
          waitUntil: goWaitUntil,
          ...(timeoutMs && timeoutMs > 0 ? { timeout: timeoutMs } : {}),
        });
      } catch (navErr: any) {
        // Some pages never reach the requested wait state (e.g. continuous
        // background requests prevent 'networkidle'). Return whatever has
        // loaded rather than failing the whole request.
        log.warn(
          `goto wait '${goWaitUntil}' did not settle for ${url}: ${navErr?.message}`,
        );
      }

      // ── Click-schedule path: N clicks → N+1 full-DOM blocks ──────────────
      if (steps.length > 0) {
        const doms = await runClickSchedule(page, url, waitForCss, steps);
        await browser.close();
        return res.status(200).json({ doms });
      }

      // ── Legacy single-block path (unchanged) ─────────────────────────────
      if (waitForCss && waitForCss.trim() !== '') {
        await page.waitForSelector(waitForCss, { state: 'visible' });
      }

      let htmlDom: string;
      if (filterCss && filterCss.trim() !== '') {
        htmlDom = await page.locator(filterCss).evaluate((el) => el.innerHTML);
      } else {
        htmlDom = await page.content();
      }

      await browser.close();

      res.set('Content-Type', 'text/html');
      return res.status(200).send(htmlDom);
    } catch (err: any) {
      log.error('Error generating HTML DOM from url', err);
      return next(err);
    }
  },
);

/**
 * Drive the click schedule and capture the DOM at each state.
 *
 * Returns `steps.length + 1` full-page HTML strings: index 0 is the page before
 * any click, index i is the page after click i and its settle delay. Both the
 * pre-capture `waitForCss` wait and each click are best-effort (logged + skipped
 * on failure) — a click-gated flow shouldn't 500 because a banner was already
 * gone or a selector was momentarily absent. Scoping (filterCss) and the
 * harvest/exclude decision are the caller's job, applied per block downstream.
 */
async function runClickSchedule(
  page: Page,
  url: string,
  waitForCss: string | undefined,
  steps: ClickStep[],
): Promise<string[]> {
  if (waitForCss && waitForCss.trim() !== '') {
    try {
      await page.waitForSelector(waitForCss, { state: 'visible' });
    } catch (e: any) {
      log.warn(
        `waitForCss '${waitForCss}' not visible before clicks for ${url}: ${e?.message}`,
      );
    }
  }

  const doms: string[] = [await page.content()];
  for (const [i, step] of steps.entries()) {
    try {
      if (step.action === 'scroll') {
        if (step.selector) {
          // Scroll a specific element into view (in-page scroll containers).
          await page
            .locator(step.selector)
            .first()
            .scrollIntoViewIfNeeded({ timeout: DEFAULT_CLICK_TIMEOUT_MS });
        } else {
          // Scroll the window to the bottom to trigger infinite-scroll /
          // lazy loading (IntersectionObserver, scroll-event handlers). Passed
          // as a string so it type-checks in this DOM-less server project.
          await page.evaluate(
            'window.scrollTo(0, document.body.scrollHeight)',
          );
        }
      } else {
        await page
          .locator(step.selector)
          .first()
          .click({ timeout: DEFAULT_CLICK_TIMEOUT_MS });
      }
    } catch (e: any) {
      log.warn(
        `clickSchedule step ${i} (${step.action} '${step.selector}') failed for ${url}: ${e?.message}`,
      );
    }
    await page.waitForTimeout(step.delayMs ?? DEFAULT_STEP_DELAY_MS);
    doms.push(await page.content());
  }
  return doms;
}

export default router;
