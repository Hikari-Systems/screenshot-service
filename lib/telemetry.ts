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

import { Attributes, Span, SpanStatusCode, Tracer } from '@opentelemetry/api';
import { config, otel } from '@hikari-systems/hs.utils';
import type { Page } from 'playwright';
import { errorType, isChallengeTitle } from './renderOutcome';

// ---------------------------------------------------------------------------
// OpenTelemetry through hs.utils' otel module: the same config keys, span and
// metric names as the Rust services (otel:enabled, otel:endpoint,
// otel:serviceName, otel:environment, …), so a compose block wires this
// service up the same way: otel__endpoint points at the node's collector
// (OTLP/HTTP, e.g. http://otel-collector:4318). It also exports the process,
// container (cgroup memory, CPU, pressure, OOM kills) and Node runtime
// metrics.
//
// Instrumented by hand rather than with auto-instrumentation: the service is
// bundled by esbuild, so require-hook patching can't reach express, and the
// interesting work happens in Chromium, which no Node instrumentation sees.
// The render spans below are made with the module's tracer, so they share the
// server spans' instrumentation scope.
// ---------------------------------------------------------------------------

const { configString } = config;

export const tracer = (): Tracer => otel.tracer();

export const initTelemetry = (): boolean =>
  otel.init({
    config: {
      serviceName: configString('otel:serviceName', 'screenshot-service'),
    },
  });

export const shutdownTelemetry = (): Promise<void> => otel.shutdown();

/**
 * Server span per request, continuing the caller's trace from its
 * traceparent header, named by route template; /healthcheck is counted in
 * the request metrics but not exported at otel:level=info.
 */
export const serverSpanMiddleware = otel.traceMiddleware();

const failSpan = (span: Span, err: any) => {
  span.recordException(err);
  span.setAttribute('error.type', errorType(err));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: `${err?.message || err}`.slice(0, 300),
  });
};

/** Run fn in a child span, recording and rethrowing any failure. */
export const inSpan = async <T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> =>
  tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (e) {
      failSpan(span, e);
      throw e;
    } finally {
      span.end();
    }
  });

const MAX_EVENTS = 20;
// Chromium's error for a request aborted as blockedbyclient; under Playwright
// it reads "net::ERR_BLOCKED_BY_CLIENT.Inspector", so match the prefix.
const BLOCKED = 'net::ERR_BLOCKED_BY_CLIENT';

/**
 * What the browser saw, recorded on the render span from the Node side:
 * the main document's HTTP status, request and failure counts, console
 * errors and page exceptions (capped), and whether the page is a bot
 * challenge. No SDK is injected into the page itself: that would change its
 * fingerprint and mostly trace the site's own analytics.
 */
export const observePage = (page: Page, span: Span) => {
  let requests = 0;
  let failed = 0;
  let blocked = 0;
  let events = 0;
  const event = (name: string, attrs: Attributes) => {
    if (events < MAX_EVENTS) span.addEvent(name, attrs);
    events += 1;
  };
  page.on('request', () => {
    requests += 1;
  });
  page.on('requestfailed', (r) => {
    // Aborted on purpose by installBlocking: counted, not reported.
    if ((r.failure()?.errorText || '').startsWith(BLOCKED)) {
      blocked += 1;
      return;
    }
    failed += 1;
    let host = '';
    try {
      host = new URL(r.url()).host;
    } catch {
      /* not a URL */
    }
    event('browser.request_failed', {
      'server.address': host,
      'browser.resource_type': r.resourceType(),
      'error.message': r.failure()?.errorText || '',
    });
  });
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) {
      span.setAttribute('browser.document.status_code', r.status());
      span.setAttribute('browser.document.url', r.url());
    }
  });
  page.on('console', (m) => {
    // A blocked request also logs "Failed to load resource: net::ERR_BLOCKED…";
    // that's ours, not the page's, so it isn't reported.
    if (m.type() === 'error' && !m.text().includes(BLOCKED))
      event('browser.console_error', { message: m.text().slice(0, 300) });
  });
  page.on('pageerror', (e) =>
    event('browser.page_error', { message: `${e.message}`.slice(0, 300) }),
  );

  // Call once the render is done (success or failure): timings and totals.
  return async () => {
    // The container's memory charge (cgroup memory.current, bytes) at the end
    // of the render, Chromium still running: what this render took the
    // container to. Absent where there is no cgroup v2.
    const memory = otel.readContainerMemoryUsage();
    if (memory !== undefined)
      span.setAttribute('container.memory.usage', memory);
    span.setAttribute('browser.requests', requests);
    span.setAttribute('browser.requests_failed', failed);
    span.setAttribute('browser.requests_blocked', blocked);
    if (events > MAX_EVENTS)
      span.setAttribute('browser.events_dropped', events - MAX_EVENTS);
    try {
      const t = (await page.evaluate(`(() => {
        const n = performance.getEntriesByType('navigation')[0];
        return n ? { dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd, bytes: n.transferSize } : null;
      })()`)) as { dcl: number; load: number; bytes: number } | null;
      if (t) {
        span.setAttribute('browser.dom_content_loaded_ms', Math.round(t.dcl));
        if (t.load > 0)
          span.setAttribute('browser.load_ms', Math.round(t.load));
        span.setAttribute('browser.document.transfer_bytes', t.bytes);
      }
      const title = await page.title();
      span.setAttribute('browser.title', title.slice(0, 200));
      if (isChallengeTitle(title)) span.setAttribute('browser.challenge', true);
    } catch {
      // Page gone or mid-navigation: totals above are still recorded.
    }
  };
};

export { errorType, failSpan };
