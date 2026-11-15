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
  // close. One launch per request fills the container's small /tmp tmpfs within
  // a day or so, after which every launch dies with ENOSPC. Give each launch its
  // own scratch dir and delete it when the browser goes away, on every path.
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

interface PageOptions {
  viewport?: { width: number; height: number };
}

/**
 * Create a context + page. In stealth mode the context gets a realistic UA,
 * locale, timezone and Accept-Language, and the evasion init script is
 * installed before navigation.
 */
export const createPage = async (
  browser: Browser,
  { viewport }: PageOptions = {},
): Promise<{ context: BrowserContext; page: Page }> => {
  if (!stealthEnabled()) {
    const page = viewport
      ? await browser.newPage({ viewport })
      : await browser.newPage();
    return { context: page.context(), page };
  }

  const locale = configString('screenshot:locale', 'en-US');
  const context = await browser.newContext({
    userAgent: userAgentFor(browser),
    locale,
    timezoneId: configString('screenshot:timezone', 'America/New_York'),
    ...(viewport ? { viewport } : {}),
    extraHTTPHeaders: { 'Accept-Language': `${locale},en;q=0.9` },
  });
  await context.addInitScript(STEALTH_INIT);
  const page = await context.newPage();
  return { context, page };
};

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
