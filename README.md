# screenshot-service

A small HTTP service that drives headless Chromium (Playwright) to:

- **render a page's DOM** after JavaScript runs — `POST /api/htmlDom/url`
- **screenshot a URL or a supplied HTML fragment** to PNG — `POST /api/screenshot/url`, `POST /api/screenshot/html`

It is the rendering backend for scrapers like
[`rss-converter`](https://github.com/Hikari-Systems/rss-converter): the caller
sends a URL plus selectors, the service returns the rendered HTML for the caller
to parse.

> Authoring requests (e.g. an LLM generating calls)? See
> [`CLAUDE.md`](./CLAUDE.md) for a task-oriented option reference and recipes.

## Endpoints

| Method & path | Purpose | Response |
| --- | --- | --- |
| `GET /healthcheck` | liveness; `503` once the temp dir is fuller than `healthcheck:tmpMaxUsedPercent` | `200 OK` |
| `POST /api/htmlDom/url` | rendered DOM of a URL (optionally after a click sequence) | `text/html` or `application/json` |
| `POST /api/screenshot/url` | PNG screenshot of a URL | `image/png` |
| `POST /api/screenshot/html` | PNG screenshot of supplied HTML | `image/png` |
| `GET /test/*` | static test harness | files |

All `POST` bodies are JSON. Requests may carry an `X-API-Key` header (sent by
clients by convention); the service is intended for in-cluster use and does not
currently enforce it.

---

## `POST /api/htmlDom/url`

Navigates to `url`, optionally waits / clicks, and returns the rendered HTML.

### Request body

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | string | — (required) | Page to render. |
| `waitUntil` | `"load"` \| `"domcontentloaded"` \| `"networkidle"` \| `"commit"` | `screenshot:waitUntil`, else `"networkidle"` | Playwright navigation wait strategy passed to `page.goto`. Use `"load"`/`"domcontentloaded"` for pages whose background traffic never lets the network go idle. |
| `blockResources` | boolean | `true` | Don't load images, fonts, media or tracker hosts (`screenshot:blockHosts`). `false` loads everything, for a page whose content only shows once an image loads. |
| `timeoutMs` | number | Playwright default (30000) | Timeout for `page.goto` only. **On timeout the request does not fail** — it logs a warning and returns whatever has loaded so far. |
| `waitForCss` | string | — | After navigation, wait for this selector to become **visible** before capturing. See the timeout note below. |
| `waitForCssTimeoutMs` | number | `screenshot:waitForCssTimeoutMs`, else `10000` | Bound on the `waitForCss` wait and on the `filterCss` lookup. |
| `filterCss` | string | — | Return only this element's `innerHTML` instead of the whole page. **Single-block path only** (see below). |
| `clickSchedule` | array of `{ selector, delayMs }` | — | Perform a sequence of clicks and return **one DOM block per state**. Switches the response to JSON. |

### Two response shapes

**1. Without `clickSchedule` (single-block, legacy):** returns `text/html`.
- If `waitForCss` or `filterCss` is set and the page is a bot challenge
  (title "Just a moment…" etc.) or its main document came back >= 400, the
  service doesn't wait: it answers **502** with a plain-text reason
  (`blocked by challenge page (403 'Just a moment...')`, `upstream HTTP 429`).
- If `waitForCss` is set, the service waits for it for `waitForCssTimeoutMs`
  (**10s** by default); if it never appears the request **500s** with the
  plain-text body `waitForCss '<sel>' not visible after 10000ms`. The render
  span's `browser.outcome` / `error.type` is `selector_timeout` (or
  `challenge` / `http_error` above).
- If `filterCss` is set, the response is that element's `innerHTML`. This uses a
  **strict locator** — if `filterCss` matches **zero or more than one** element
  the request **500s** (zero: after the same `waitForCssTimeoutMs` bound). Use a selector that resolves to exactly one node.
- Otherwise the response is the full `page.content()`.

**2. With a non-empty `clickSchedule` (multi-block):** returns
`application/json` `{ "doms": [ "<html>", ... ] }`.
- For *N* click steps you get **N+1** blocks: index `0` is the page before any
  click; index `i` is the page after click `i` and its `delayMs` settle wait.
- Each block is the **full page** (`page.content()`); `filterCss` is **not**
  applied — the caller scopes/extracts each block itself.
- `waitForCss` (if given) is awaited **tolerantly** here — a timeout logs a
  warning and proceeds (consent-gated content often isn't visible until a click).
- Clicks are **best-effort**: a missing/failed selector logs a warning and the
  sequence continues (it does **not** 500). Each click uses a 10s timeout; each
  step waits `delayMs` (default 1000ms) afterwards.

`clickSchedule` is for content that only appears after interaction —
dismissing a cookie banner, "Load more", or paging "Next" through a list. Items
in the schedule may carry extra fields (e.g. `harvest`, per-step selectors); the
service ignores everything except `selector` and `delayMs`.

### Examples

Simplest — wait for the network to settle, return the whole DOM:

```sh
curl -X POST http://localhost:3000/api/htmlDom/url \
  -H 'Content-Type: application/json' -H 'X-API-Key: <key>' \
  -d '{"url":"https://example.com/news"}'
```

Wait for a selector, return a scoped fragment (single-block path):

```json
{ "url": "https://example.com/news",
  "waitForCss": "ul.results",
  "filterCss": "ul.results",
  "waitUntil": "networkidle",
  "timeoutMs": 30000 }
```

Paginate — return page 1 plus 4 "Next" pages as 5 DOM blocks:

```json
{ "url": "https://www.fda.gov/news-events/fda-newsroom/press-announcements",
  "waitUntil": "networkidle", "timeoutMs": 30000,
  "clickSchedule": [
    { "selector": "li.pager__item--next a", "delayMs": 3000 },
    { "selector": "li.pager__item--next a", "delayMs": 3000 },
    { "selector": "li.pager__item--next a", "delayMs": 3000 },
    { "selector": "li.pager__item--next a", "delayMs": 3000 }
  ] }
```

→ `{ "doms": [ "<page1>", "<page2>", "<page3>", "<page4>", "<page5>" ] }`

---

## `POST /api/screenshot/url` and `/api/screenshot/html`

Render to a PNG (`image/png`).

| Field | Type | Notes |
| --- | --- | --- |
| `width`, `height` | string/number | Viewport size (required). |
| `url` | string | `/url` only — page to screenshot. |
| `html` | string | `/html` only — HTML to `setContent` and screenshot. Body limit `server:postLimit` (default `10mb`). |
| `transparent` | `"true"`\|`"false"` | Default `"true"` — omit background. |

Both navigate/`setContent` with `waitUntil: "networkidle"` and capture a PNG.

---

## Configuration

Config is layered (lowest → highest precedence) by
[`hs.utils`](https://github.com/Hikari-Systems/hs-utils-rs): `config.json` →
`${CONFIG_PATH:-/sandbox}/config.json` overlay → environment variables with `__`
as the path separator (e.g. `screenshot__stealth=false`).

| Key | Default | Description |
| --- | --- | --- |
| `server:port` | `3000` | Listen port. |
| `server:postLimit` | `"10mb"` | Max body size for `/api/screenshot/html`. |
| `log:level` | `info` | Log level (`debug` logs each request). |
| `log:showHtml` | `false` | Log full HTML on screenshot/html (debug). |
| `screenshot:stealth` | `true` | Anti-bot evasion: realistic UA/locale/timezone, an evasion init script, and the **full Chromium** build. |
| `screenshot:browserChannel` | `"chromium"` | In stealth mode, the Playwright channel to launch. Set to `""` to use the lightweight `headless_shell` instead of full Chromium. |
| `screenshot:userAgent` | `""` | Override the stealth User-Agent. |
| `screenshot:locale` | `"en-US"` | Stealth context locale + `Accept-Language`. |
| `screenshot:timezone` | `"America/New_York"` | Stealth context timezone. |
| `screenshot:minHostIntervalMs` | `1500` | Per-host politeness throttle (min gap between requests to the same host). |
| `screenshot:waitForCssTimeoutMs` | `10000` | Default bound (ms) on the `waitForCss` wait and `filterCss` lookup; a request's `waitForCssTimeoutMs` overrides it. |
| `screenshot:challengeWaitMs` | `0` | When a selector was asked for and the page is a bot challenge, give it this long (ms) to clear itself before failing with `challenge`. `0` fails at once. |
| `screenshot:waitUntil` | `"networkidle"` | `waitUntil` for DOM renders whose request doesn't set one. |
| `screenshot:blockResources` | `true` | Block heavy resources and trackers (DOM renders: types + hosts; PNG renders: hosts only). |
| `screenshot:blockResourceTypes` | `"image,font,media"` | Playwright resource types blocked on DOM renders. |
| `screenshot:blockHosts` | analytics and ad hosts (see `lib/browser.ts`) | Comma list; a host or any subdomain of it is blocked. |
| `screenshot:maxConcurrentRenders` | `4` | Renders running at once on the shared browser; more queue (FIFO), none are rejected. |
| `screenshot:browserMaxRenders` | `200` | Renders on one browser before it is recycled (`0` = no limit). |
| `screenshot:browserMaxAgeMs` | `1800000` | Age (ms) after which the browser is recycled (`0` = no limit). |
| `healthcheck:tmpMaxUsedPercent` | `90` | `/healthcheck` returns 503 once the temp dir (the `/tmp` tmpfs) is this % full, so the runtime can restart the container. `0` disables. Env: `healthcheck__tmpMaxUsedPercent`. |

### One shared browser

Chromium is launched once (lazily, on the first render) and shared: every
request gets its own `BrowserContext` (cookies, storage, UA/locale, blocking
rules), which is closed when the request ends, success or failure. The browser
is replaced if it crashes or disconnects, and recycled after
`screenshot:browserMaxRenders` renders or `screenshot:browserMaxAgeMs`: new
requests go to a fresh browser and the old one is closed once its in-flight
renders finish. On SIGTERM the server closes it. Render spans carry
`browser.reused`, `browser.renders_on_browser` and `browser.queue_ms`; a
`browser.launch` span appears only when a launch actually happens. All three
endpoints use the same browser (`/api/screenshot/html` with a plain,
non-stealth context).

### Stealth vs headless shell

In **stealth** mode (the default) the service launches the full Chromium build
(`channel: 'chromium'`) because the lightweight `headless_shell` has a distinct,
detectable fingerprint. Full Chromium needs a complete graphics/sandbox stack; in
some constrained environments (e.g. certain WSL2 containers) it can fail to
launch with `browserType.launch: ... browser has been closed`. If you hit that,
either run non-stealth (`screenshot__stealth=false`) or keep stealth but use the
shell (`screenshot__browserChannel=""`).

## Develop & run

```sh
npm ci
npm run build           # tsc -> es5/
npm run build:esbuild   # bundle es5/ -> dist/server.bundle.js
npm test                # jest
npm start               # node es5/server.js
```

```sh
docker compose up --build
```

CI builds a multi-arch image to `ghcr.io/hikari-systems/screenshot-service:<branch>`
(and `:latest`, `:<sha>`) on push.

## License

Copyright 2025-2026 Hikari Systems.

Licensed under the [Apache License, Version 2.0](./LICENSE). See
[`NOTICE`](./NOTICE) for attribution. Unless required by applicable law or
agreed to in writing, software distributed under the License is distributed on
an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
or implied.
