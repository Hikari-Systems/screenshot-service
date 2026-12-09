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

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { config, logging } from '@hikari-systems/hs.utils';
import {
  Browser,
  BrowserContext,
  LaunchOptions,
  Page,
  chromium,
} from 'playwright';
import type { Span } from '@opentelemetry/api';
import { BrowserPool, Lease } from './browserPool';
import { inSpan } from './telemetry';

const { configBoolean, configString, configInteger } = config;
const log = logging('browser');

// ---------------------------------------------------------------------------
// Stealth browser helper
//
// Investor-relations pages are public material that issuers intend to be read,
// but datacenter-hosted headless Chromium gets caught by blanket bot rules
// (the "Just a moment…" Cloudflare interstitial) because vanilla Playwright
// advertises a `HeadlessChrome` UA, exposes `navigator.webdriver`, and ships
// the AutomationControlled tells. This helper normalises those signals so a
// headless render looks like an ordinary browser. It is fingerprint
// normalisation only — no CAPTCHA/Turnstile solving and no proxying. Pages
// that still challenge are left to the caller's challenge-detection path so
// they are recorded as clean failures rather than stored as interstitial
// garbage.
//
// Everything here is config-gated (`screenshot:stealth`, default on) so the
// behaviour can be turned off without a code change.
// ---------------------------------------------------------------------------

// Container-necessity flags (sandbox/shm) are kept; the headless/automation
// tells (`--single-process`, `--no-zygote`, `--disable-gpu`) are dropped in
// stealth mode because they correlate with bots and `--single-process` in
// particular tends to break the JS challenge.
const BASE_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
];
const CONTAINER_ARGS = ['--disable-gpu', '--no-zygote', '--single-process'];
const STEALTH_ARGS = ['--disable-blink-features=AutomationControlled'];

// Patches applied in the page context before any site script runs. These cover
// the cheap, high-signal headless tells Cloudflare's JS challenge inspects.
const STEALTH_INIT = `
  // navigator.webdriver -> undefined
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

  // A real Chrome exposes window.chrome
  if (!window.chrome) {
    window.chrome = { runtime: {} };
  }

  // Non-empty plugins / mimeTypes (headless reports zero)
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });

  // permissions.query consistency for 'notifications'
  const _query = window.navigator.permissions && window.navigator.permissions.query;
  if (_query) {
    window.navigator.permissions.query = (params) =>
      params && params.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : _query(params);
  }

  // WebGL vendor/renderer spoof (headless reports SwiftShader/Google)
  try {
    const _getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (p) {
      if (p === 37445) return 'Intel Inc.';
      if (p === 37446) return 'Intel Iris OpenGL Engine';
      return _getParameter.call(this, p);
    };
  } catch (e) { /* no webgl */ }
`;

const stealthEnabled = (): boolean => configBoolean('screenshot:stealth', true);

/**
 * Build a realistic desktop-Chrome UA from the *actual* bundled Chromium
 * version so the UA and the JS engine agree (a mismatch is itself a tell).
 * Overridable via `screenshot:userAgent`.
 */
const userAgentFor = (browser: Browser): string => {
  const override = configString('screenshot:userAgent', '');
  if (override) return override;
  const major = (browser.version().split('.')[0] || '124').trim();
  return (
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ` +
    `(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  );
};

/**
 * Launch Chromium. In stealth mode the automation/headless launch tells are
 * dropped and AutomationControlled is disabled.
 */
export const launchBrowser = async (
  extraArgs: string[] = [],
): Promise<Browser> => {
  const stealth = stealthEnabled();
  const args = stealth
    ? [...BASE_ARGS, ...STEALTH_ARGS, ...extraArgs]
    : [...BASE_ARGS, ...CONTAINER_ARGS, ...extraArgs];
  const opts: LaunchOptions = { headless: true, args };
  // In stealth mode use the full Chromium build in new-headless mode
  // (channel 'chromium') rather than Playwright's lightweight
  // `headless_shell`, whose distinct fingerprint is itself a bot tell. The
  // full build also presents a real graphics/codec stack. Overridable /
  // disable-able via `screenshot:browserChannel` ('' = default shell).
  if (stealth) {
    const channel = configString('screenshot:browserChannel', 'chromium');
    if (channel) opts.channel = channel;
  }

  // Chromium leaves an org.chromium.Chromium.* singleton dir in TMPDIR and a
  // profile under $XDG_CONFIG_HOME on every launch, and doesn't remove them on
  // close. Launching per request used to fill the container's small /tmp tmpfs
  // within a day; the pool now recycles browsers far less often, but each
  // launch still gets its own scratch dir, deleted when the browser goes away
  // (closed, recycled or crashed), on every path.
  const scratch = await mkdtemp(join(tmpdir(), 'chromium-run-'));
  opts.env = {
    ...process.env,
    TMPDIR: scratch,
    XDG_CONFIG_HOME: scratch,
    XDG_CACHE_HOME: scratch,
  };
  const cleanup = () =>
    rm(scratch, { recursive: true, force: true }).catch(() => {});
  let browser: Browser;
  try {
    browser = await chromium.launch(opts);
  } catch (e) {
    await cleanup();
    throw e;
  }
  browser.on('disconnected', cleanup);
  return browser;
};

// ---------------------------------------------------------------------------
// Request blocking. A DOM render only needs the document, its scripts, styles
// and data calls: images, fonts and media are pure cost (bandwidth, decode
// CPU, and requests that keep 'networkidle' from settling). Analytics and ad
// beacons are cost for every render, PNG ones included. Blocked requests are
// aborted as `blockedbyclient`, which is what an ad blocker looks like to the
// page, and are counted separately from real failures in the render span.
// ---------------------------------------------------------------------------

/** What to block: `dom` = heavy resource types + trackers, `trackers` = trackers only. */
export type BlockMode = 'dom' | 'trackers' | 'none';

const DEFAULT_BLOCK_TYPES = 'image,font,media';
const DEFAULT_BLOCK_HOSTS = [
  // analytics / tag managers
  'googletagmanager.com',
  'google-analytics.com',
  'analytics.google.com',
  'hotjar.com',
  'clarity.ms',
  'cdn.segment.com',
  'api.segment.io',
  'cdn.heapanalytics.com',
  'fullstory.com',
  'mouseflow.com',
  'script.crazyegg.com',
  'js-agent.newrelic.com',
  'bam.nr-data.net',
  'demdex.net',
  'omtrdc.net',
  'scorecardresearch.com',
  'quantserve.com',
  // ads / conversion pixels
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'connect.facebook.net',
  'snap.licdn.com',
  'px.ads.linkedin.com',
  'bat.bing.com',
  'static.ads-twitter.com',
  'analytics.tiktok.com',
  'adsrvr.org',
].join(',');

const csv = (s: string): string[] =>
  s
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

const hostBlocked = (host: string, hosts: string[]): boolean =>
  hosts.some((h) => host === h || host.endsWith(`.${h}`));

export const installBlocking = async (
  context: BrowserContext,
  mode: BlockMode,
): Promise<void> => {
  if (mode === 'none' || !configBoolean('screenshot:blockResources', true)) {
    return;
  }
  const types = new Set(
    mode === 'dom'
      ? csv(configString('screenshot:blockResourceTypes', DEFAULT_BLOCK_TYPES))
      : [],
  );
  const hosts = csv(configString('screenshot:blockHosts', DEFAULT_BLOCK_HOSTS));
  await context.route('**/*', (route) => {
    const req = route.request();
    let host = '';
    try {
      host = new URL(req.url()).hostname.toLowerCase();
    } catch {
      /* data: and the like: never blocked */
    }
    // The page's own document is never blocked, whatever its type.
    if (
      !req.isNavigationRequest() &&
      (types.has(req.resourceType()) || (host && hostBlocked(host, hosts)))
    ) {
      return route.abort('blockedbyclient');
    }
    return route.fallback();
  });
};

interface PageOptions {
  viewport?: { width: number; height: number };
  block?: BlockMode;
}

/**
 * Create a context + page. In stealth mode the context gets a realistic UA,
 * locale, timezone and Accept-Language, and the evasion init script is
 * installed before navigation.
 */
export const createPage = async (
  browser: Browser,
  { viewport, block = 'none' }: PageOptions = {},
): Promise<{ context: BrowserContext; page: Page }> => {
  const stealth = stealthEnabled();
  const locale = configString('screenshot:locale', 'en-US');
  const context = await browser.newContext(
    stealth
      ? {
          userAgent: userAgentFor(browser),
          locale,
          timezoneId: configString('screenshot:timezone', 'America/New_York'),
          ...(viewport ? { viewport } : {}),
          extraHTTPHeaders: { 'Accept-Language': `${locale},en;q=0.9` },
        }
      : { ...(viewport ? { viewport } : {}) },
  );
  try {
    if (stealth) await context.addInitScript(STEALTH_INIT);
    await installBlocking(context, block);
    const page = await context.newPage();
    return { context, page };
  } catch (e) {
    // The browser is shared: a half-made context must not outlive the request.
    await context.close().catch(() => {});
    throw e;
  }
};

// ---------------------------------------------------------------------------
// The shared browser (lib/browserPool.ts). Every render leases it and gets its
// own BrowserContext, closed in `finally` whatever happens; the browser itself
// is only closed by the pool (recycle, crash, shutdown). That keeps the
// orphaned-Chromium / pids-cgroup guarantee the per-request launch had: a
// failed render leaks no context, a crashed browser is closed and replaced.
// ---------------------------------------------------------------------------

let pool: BrowserPool<Browser> | undefined;

export const browserPool = (): BrowserPool<Browser> => {
  if (!pool) {
    pool = new BrowserPool<Browser>({
      // Only an actual launch gets a browser.launch span.
      launch: () =>
        inSpan('browser.launch', {}, async () => {
          const browser = await launchBrowser();
          log.info(`launched shared browser ${browser.version()}`);
          return browser;
        }),
      maxRenders: configInteger('screenshot:browserMaxRenders', 200),
      maxAgeMs: configInteger('screenshot:browserMaxAgeMs', 30 * 60 * 1000),
      maxConcurrent: configInteger('screenshot:maxConcurrentRenders', 4),
      onError: (message, err) => log.warn(`${message}: ${err}`),
    });
  }
  return pool;
};

/** Close the shared browser(s), e.g. on SIGTERM. */
export const closeBrowserPool = async (): Promise<void> => {
  await pool?.close();
};

/**
 * Lease the shared browser for one render, recording on `span` whether it was
 * reused, its render count and the time queued for a slot. The lease is
 * always released; `fn` must close any context it makes.
 */
export const withBrowser = async <T>(
  span: Span | undefined,
  fn: (browser: Browser) => Promise<T>,
): Promise<T> => {
  const lease: Lease<Browser> = await browserPool().acquire();
  span?.setAttributes({
    'browser.reused': lease.reused,
    'browser.renders_on_browser': lease.rendersOnBrowser,
    'browser.queue_ms': lease.queuedMs,
  });
  try {
    return await fn(lease.browser);
  } finally {
    await lease.release();
  }
};

/** withBrowser + a fresh context/page from createPage, closed afterwards. */
export const withPage = async <T>(
  span: Span | undefined,
  options: PageOptions,
  fn: (page: Page) => Promise<T>,
): Promise<T> =>
  withBrowser(span, async (browser) => {
    const { context, page } = await createPage(browser, options);
    try {
      return await fn(page);
    } finally {
      await context.close().catch(() => {});
    }
  });

// ---------------------------------------------------------------------------
// Per-host politeness throttle. Keeps a minimum gap between requests to the
// same host so we stay light on IR servers (and trip bot rules less). In-process
// only — good enough for a single screenshot worker.
// ---------------------------------------------------------------------------
const lastHit = new Map<string, number>();

export const throttleHost = async (rawUrl: string): Promise<void> => {
  const minIntervalMs = configInteger('screenshot:minHostIntervalMs', 1500);
  if (minIntervalMs <= 0) return;
  let host: string;
  try {
    host = new URL(rawUrl).host;
  } catch {
    return; // not throttling something we can't parse
  }
  const now = Date.now();
  const prev = lastHit.get(host) ?? 0;
  const wait = prev + minIntervalMs - now;
  if (wait > 0) {
    log.debug(`throttling ${host} for ${wait}ms`);
    await new Promise<void>((r) => {
      setTimeout(r, wait);
    });
  }
  lastHit.set(host, Date.now());
};
