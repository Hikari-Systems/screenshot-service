# CLAUDE.md — screenshot-service

Guidance for writing code/instructions that call this service. For the prose
overview see [`README.md`](./README.md). This file is the **option reference +
decision guide**.

## What it is

A Playwright (headless Chromium) renderer behind a tiny Express API. You give it
a URL; it runs the page's JS and hands back the rendered HTML (or a PNG). It does
**not** parse, extract, or transform — the caller does that. Errors surface as
HTTP 500 with an HTML error body, except the recognisable render failures below
(challenge page, upstream HTTP error, selector timeout), which answer with a
one-line `text/plain` reason.

Base URL in-cluster: `http://screenshot-service:3000`. All POST bodies are JSON;
send `Content-Type: application/json` and (by convention) `X-API-Key`.

## Pick the endpoint

- Need the **HTML/DOM** of a page → `POST /api/htmlDom/url`.
- Need a **PNG** of a page → `POST /api/screenshot/url`.
- Need a **PNG of HTML you already have** → `POST /api/screenshot/html`.

## `POST /api/htmlDom/url` — every option

```jsonc
{
  "url": "https://…",          // required
  "waitUntil": "networkidle",   // load | domcontentloaded | networkidle | commit (default: screenshot:waitUntil, else networkidle)
  "timeoutMs": 30000,           // page.goto timeout ONLY; on timeout returns partial DOM, no error
  "waitForCss": "ul.results",   // wait for selector visible before capture
  "waitForCssTimeoutMs": 10000, // bound on the waitForCss wait and the filterCss lookup (default: screenshot:waitForCssTimeoutMs, else 10000)
  "filterCss": "ul.results",    // return this element's innerHTML (single-block path only)
  "blockResources": true,       // default true: images, fonts, media and tracker hosts aren't loaded; false loads everything
  "clickSchedule": [            // optional; presence switches the response to JSON multi-DOM
    { "selector": "a.next", "delayMs": 1500 }
  ]
}
```

### Decision guide

1. **Page is server-rendered / content already in HTML** → just send `url`. Add
   `waitUntil: "domcontentloaded"` if `networkidle` is slow or never settles.
2. **Content appears after an XHR/JS render** → add `waitForCss` for an element
   that only exists once the list is present. (Single-block path: this wait is
   **strict, 10s** by default (`waitForCssTimeoutMs`); if it never appears you
   get a 500 `waitForCss '…' not visible after 10000ms`. If the page is a bot
   challenge or an HTTP >= 400 page the service doesn't wait at all — see
   "Failure outcomes".)
3. **You only want a sub-tree** → add `filterCss`. It must match **exactly one**
   element (strict locator) — 0 or 2+ matches ⇒ 500. Prefer an `id` or a unique
   container; do **not** use comma selectors like `main, div.content`.
4. **Content is gated behind a click** (cookie consent, "Load more", "Next") →
   use `clickSchedule` (below). Don't use `filterCss` here — scope client-side.

### `clickSchedule` (multi-DOM)

Presence of a non-empty `clickSchedule` changes everything about the response:

- Response is `application/json`: `{ "doms": ["<html0>", "<html1>", …] }`.
- **N steps → N+1 blocks.** `doms[0]` is pre-click; `doms[i]` is after click `i`
  + its `delayMs` settle wait.
- Each block is the **whole page** (`page.content()`). `filterCss` is **ignored**
  on this path — apply your own scoping/extraction to each block.
- `waitForCss` is **tolerant** here (timeout → warn + proceed).
- Clicks are **best-effort**: a missing selector logs a warning and the sequence
  continues (no 500). Each click has a 10s timeout; `delayMs` defaults to 1000ms.
- The service reads only `selector` and `delayMs` from each entry; any other
  keys (e.g. `harvest`, per-step selectors a caller like rss-converter adds) are
  ignored here.

Use the same selector repeatedly to walk a stable pager:

```json
{ "url": "https://site/list", "clickSchedule": [
  { "selector": "a[rel=next]", "delayMs": 2000 },
  { "selector": "a[rel=next]", "delayMs": 2000 }
]}
```

→ 3 blocks: list page 1, page 2, page 3. (Click delays must be long enough for
the next page to render; there is no per-step `waitForCss`.)

Cookie-consent unlock, then capture:

```json
{ "url": "https://site/news", "clickSchedule": [
  { "selector": "#onetrust-accept-btn-handler", "delayMs": 800 }
]}
```

→ 2 blocks: `doms[0]` is the gated page, `doms[1]` is post-consent. The caller
decides which to keep.

## `POST /api/screenshot/url` / `/html`

```jsonc
{ "url": "https://…", "width": 1200, "height": 800, "transparent": "false" }
// or, for /html:
{ "html": "<div>…</div>", "width": 1200, "height": 800 }
```

Returns `image/png`. Always renders with `waitUntil: "networkidle"`. `/html`
honours the `server:postLimit` body cap (default `10mb`).

## Gotchas

- **`filterCss` is strict** (single match) on the non-clickSchedule path — the #1
  cause of surprise 500s. If you need a multi-match container, fetch the full DOM
  (omit `filterCss`) and scope client-side.
- **`waitForCss` 10s strict timeout** (`waitForCssTimeoutMs` /
  `screenshot:waitForCssTimeoutMs`) on the single-block path becomes a 500 if
  the selector never shows on a real page (wrong selector, lazy content). The
  same bound applies to the `filterCss` lookup. On the `clickSchedule` path the
  wait is tolerant.
- **Challenge / error pages fail fast** when a selector was asked for: no
  selector wait, a 502 instead (see "Failure outcomes").
- **`networkidle` can hang** on pages with long-polling/analytics; `timeoutMs`
  bounds it (and partial DOM is returned), or switch `waitUntil`.
- **Anti-bot blocks** (Akamai/Cloudflare "Access Denied", reCAPTCHA) return a
  200 with a block-page body — not an error — unless a `waitForCss`/`filterCss`
  was asked for (then a 502 `challenge`). Inspect the DOM; no option fixes a
  hard edge block. Stealth mode helps with soft fingerprinting only.
- **Blocked resources**: DOM renders don't load images, fonts, media or the
  tracker hosts in `screenshot:blockHosts` (PNG renders block only the trackers).
  A page whose list only becomes *visible* once an image loads can then fail a
  `waitForCss`; send `blockResources: false` for it. The render span counts them
  as `browser.requests_blocked`.
- **Per-host throttle** (`screenshot:minHostIntervalMs`, default 1500ms) serialises
  requests to the same host — expect added latency on bursts.
- **Shared browser, queued renders**: one long-lived Chromium serves every
  render (a fresh context each), at most `screenshot:maxConcurrentRenders`
  (default 4) at once — more requests queue (span attribute `browser.queue_ms`)
  rather than fail. A burst therefore adds latency, not errors.
- **Stealth launch** uses full Chromium and may fail to launch in constrained
  sandboxes; see the README's "Stealth vs headless shell".

## Failure outcomes (single-block path with `waitForCss` / `filterCss`)

Checked straight after navigation, from the main document's status and title:

| Outcome | When | Status | Body (`text/plain`) |
| --- | --- | --- | --- |
| `challenge` | title is a bot interstitial ("Just a moment…", "Attention Required", "Access Denied", captcha) | 502 | `blocked by challenge page (403 'Just a moment...')` |
| `http_error` | main document status >= 400 (429, 502, 504…) | 502 | `upstream HTTP 429` |
| `selector_timeout` | a real page, but the selector didn't show in time | 500 | `waitForCss 'ul.x' not visible after 10000ms` / `filterCss '#x' not found after 10000ms` |

The outcome is the render span's `browser.outcome` and `error.type`. Without a
selector, a challenge/error page is still returned as a 200 (the caller
inspects it). On the `clickSchedule` path a challenge/error page skips the
pre-click wait but is still captured (200, `browser.outcome` set).
`screenshot:challengeWaitMs` (default 0 = off) gives a JS challenge that long to
clear itself before it counts.

## Behaviour-affecting config

These are service config (not per-request): `screenshot:stealth`,
`screenshot:browserChannel`, `screenshot:userAgent`, `screenshot:locale`,
`screenshot:timezone`, `screenshot:minHostIntervalMs`, `server:postLimit`,
`healthcheck:tmpMaxUsedPercent` (default 90; `/healthcheck` 503s above it),
`screenshot:waitUntil` (default `waitUntil` when the request has none; default
`networkidle`), `screenshot:blockResources` (default true),
`screenshot:blockResourceTypes` (default `image,font,media`),
`screenshot:blockHosts` (comma list, suffix match; defaults in `lib/browser.ts`),
`screenshot:waitForCssTimeoutMs` (default 10000; per request `waitForCssTimeoutMs`),
`screenshot:challengeWaitMs` (default 0),
`screenshot:maxConcurrentRenders` (default 4; renders past it queue),
`screenshot:browserMaxRenders` (default 200) and `screenshot:browserMaxAgeMs`
(default 1800000) — the shared browser is recycled after either (0 = no limit).
`otel:enabled`, `otel:endpoint` (OTLP/HTTP base, e.g. `http://otel-collector:4318`),
`otel:serviceName`, `otel:environment`, `otel:metricsIntervalSecs` (60) … — same
keys as the Rust services, read by hs.utils' `otel` module (its README has the
full list). `config.json` sets `otel:level=info` (so `/healthcheck` is counted,
not exported) and `otel:apiKeyRequired=false` (the collector holds the key). Set via
`config.json`, the `/sandbox` overlay, or `__`-separated env vars
(`screenshot__stealth=false`). See README for the full table.

## Code map

- `lib/route/htmlDom.ts` — DOM endpoint + `runClickSchedule`.
- `lib/renderOutcome.ts` — selector timeout resolution, `classifyPage`
  (challenge / http_error), `RenderOutcomeError`, `errorType`.
- `lib/clickSchedule.ts` — `normalizeClickSchedule` (coerces/validates steps).
- `lib/route/screenshot.ts` — PNG endpoints.
- `lib/browser.ts` — `launchBrowser` / `createPage` (stealth) / `throttleHost`,
  and the shared pool: `browserPool`, `withBrowser` / `withPage` (lease + fresh
  context, always closed), `closeBrowserPool` (SIGTERM, from `lib/server.ts`).
- `lib/browserPool.ts` — `BrowserPool` (lazy single launch, relaunch on
  disconnect, recycle + drain after N renders / M ms, concurrency `semaphore`);
  launcher injected, unit tested with a fake in `__tests__/browserPool.ts`.
- `lib/index.ts` — route wiring.
- `lib/telemetry.ts` — OTel via hs.utils `otel` (init, server span per request
  continuing the caller's `traceparent`, process/container/runtime metrics),
  plus `browser.render` / `browser.screenshot` spans with child steps, and what
  the browser saw (document status, request failures, console errors, timings,
  bot challenge, the container's `container.memory.usage` at render end) as
  attributes and events.
