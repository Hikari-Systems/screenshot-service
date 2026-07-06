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

// Serializer (evaluated in the page) that walks the DOM and inlines OPEN shadow
// roots as regular children, so `page.content()`-style output includes content
// rendered by web components (e.g. Vue `defineCustomElement`, which mounts into a
// shadow root by default). Without this, such content is visible in the browser
// but stripped from the serialized outerHTML. Passed as a string expression to
// keep this DOM-less server project type-clean. Closed shadow roots remain
// unreachable (by spec) and simply serialize empty, same as before.
const SERIALIZE_WITH_SHADOW = `(() => {
  const VOID = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
  const esc = (s) => (s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const escAttr = (s) => (s || '').replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  function ser(node) {
    const t = node.nodeType;
    if (t === 3) return esc(node.textContent);
    if (t === 8) return '<!--' + (node.textContent || '') + '-->';
    if (t !== 1) return '';
    const el = node;
    const tag = el.tagName.toLowerCase();
    let attrs = '';
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      attrs += ' ' + a.name + '="' + escAttr(a.value) + '"';
    }
    if (VOID.has(tag)) return '<' + tag + attrs + '>';
    let inner = '';
    if (el.shadowRoot) {
      const kids = el.shadowRoot.childNodes;
      for (let i = 0; i < kids.length; i++) inner += ser(kids[i]);
    }
    const src = tag === 'template' && el.content ? el.content.childNodes : el.childNodes;
    for (let i = 0; i < src.length; i++) inner += ser(src[i]);
    return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
  }
  return '<!DOCTYPE html>' + ser(document.documentElement);
})()`;

// page.content() (and the in-page serializer) can throw transiently when the page
// begins a client-side navigation between goto settling and serialization — even
// after `networkidle`, a JS redirect / meta-refresh / SPA route swap tears down
// the execution context and Playwright reports "Unable to retrieve content
// because the page is navigating and changing the content". Left unhandled this
// surfaces as an HTTP 500. Wait for the page to settle and retry a few times
// before giving up, so a mid-flight navigation yields the post-navigation DOM
// instead of an error.
async function contentWithRetry(page: Page): Promise<string> {
  let lastErr: any;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await page.content();
    } catch (e: any) {
      lastErr = e;
      if (!/navigating and changing the content/i.test(e?.message || '')) {
        throw e;
      }
      log.warn(
        `page.content() during navigation (attempt ${attempt + 1}); waiting for settle`,
      );
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
      } catch {
        // Ignore settle-wait failure and retry the content read anyway.
      }
    }
  }
  throw lastErr;
}

// Serialize the page DOM. When `expandShadow` is false (the default) this is just
// the native page.content(). When true, open shadow roots are inlined so content
// rendered by web components (e.g. Vue `defineCustomElement`) is captured — with a
// fallback to page.content() if the in-page serializer throws, so it can never
// regress a fetch that previously worked. Shadow expansion is opt-in per request
// (body flag `expandShadowDom`) because the custom serializer is marginally more
// expensive and only a small minority of pages need it. Both paths retry through
// `contentWithRetry` so a client-side navigation in flight doesn't 500 the request.
async function serializeDom(
  page: Page,
  expandShadow: boolean,
): Promise<string> {
  if (!expandShadow) {
    return contentWithRetry(page);
  }
  try {
    const html = await page.evaluate(SERIALIZE_WITH_SHADOW);
    if (typeof html === 'string' && html.length > 0) {
      return html;
    }
  } catch (e: any) {
    log.warn(`shadow-DOM serialize failed, falling back to page.content(): ${e?.message}`);
  }
  return contentWithRetry(page);
}

router.post(
  '/url',
  express.json(),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const {
      url,
      waitForCss,
      filterCss,
      waitUntil,
      timeoutMs,
      clickSchedule,
      expandShadowDom,
    } = req.body as {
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
      // Opt-in: inline OPEN shadow roots in the returned HTML so content
      // rendered by web components (Vue `defineCustomElement`, etc.) is
      // captured. Off by default — most pages don't need it and the native
      // page.content() is cheaper. Applies to both the single-block and
      // clickSchedule paths.
      expandShadowDom?: boolean;
    };

    const goWaitUntil = waitUntil || 'networkidle';
    const steps = normalizeClickSchedule(clickSchedule);
    const expandShadow = expandShadowDom === true;

    log.debug(
      `HTML DOM request for url: ${url} filterCss: ${filterCss} waitForCss: ${waitForCss} waitUntil: ${goWaitUntil} clicks: ${steps.length}`,
    );

    try {
      await throttleHost(url);
      const browser = await launchBrowser();
      try {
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
          const doms = await runClickSchedule(
            page,
            url,
            waitForCss,
            steps,
            expandShadow,
          );
          return res.status(200).json({ doms });
        }

        // ── Legacy single-block path (unchanged) ─────────────────────────────
        if (waitForCss && waitForCss.trim() !== '') {
          await page.waitForSelector(waitForCss, { state: 'visible' });
        }

        let htmlDom: string;
        if (filterCss && filterCss.trim() !== '') {
          htmlDom = await page
            .locator(filterCss)
            .evaluate((el) => el.innerHTML);
        } else {
          htmlDom = await serializeDom(page, expandShadow);
        }

        res.set('Content-Type', 'text/html');
        return res.status(200).send(htmlDom);
      } finally {
        // Always tear the browser down — on the success returns above and on any
        // throw (waitForSelector, serialize, filterCss evaluate, …). Otherwise a
        // failed render orphans its Chromium process tree, which piles up until
        // the pids cgroup cap is hit and every launch fails EAGAIN. See the tini
        // note in the Dockerfile for the zombie-reaping half of the fix.
        await browser.close().catch(() => {});
      }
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
  expandShadow: boolean,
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

  const doms: string[] = [await serializeDom(page, expandShadow)];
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
    doms.push(await serializeDom(page, expandShadow));
  }
  return doms;
}

export default router;
