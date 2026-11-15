import {
  Attributes,
  Span,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { config, logging } from '@hikari-systems/hs.utils';
import { NextFunction, Request, Response } from 'express';
import type { Page } from 'playwright';

// ---------------------------------------------------------------------------
// OpenTelemetry tracing, configured with the same keys the Rust services read
// (otel:enabled, otel:endpoint, otel:serviceName, otel:environment), so a
// compose block wires this service up the same way: otel__endpoint points at
// the node's collector (OTLP/HTTP, e.g. http://otel-collector:4318).
//
// Instrumented by hand rather than with auto-instrumentation: the service is
// bundled by esbuild, so require-hook patching can't reach express, and the
// interesting work happens in Chromium, which no Node instrumentation sees.
// ---------------------------------------------------------------------------

const { configBoolean, configString } = config;
const log = logging('telemetry');

const TRACER = 'screenshot-service';
let provider: TracerProvider | undefined;

export const tracer = () => trace.getTracer(TRACER);

export const initTelemetry = (): void => {
  if (!configBoolean('otel:enabled', false)) {
    log.info('otel disabled (otel:enabled is not true)');
    return;
  }
  const endpoint = configString(
    'otel:endpoint',
    'http://localhost:4318',
  ).replace(/\/+$/, '');
  const serviceName = configString('otel:serviceName', 'screenshot-service');
  const environment = configString('otel:environment', '');

  provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      ...(environment ? { 'deployment.environment': environment } : {}),
    }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      }),
    ],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  log.info(`otel enabled: ${serviceName} -> ${endpoint}`);
};

export const shutdownTelemetry = async (): Promise<void> => {
  await provider?.shutdown().catch(() => {});
};

// Paths that are polled by the runtime, not called by anyone: not traced.
const QUIET_PATHS = new Set(['/healthcheck']);

/**
 * Server span per request, continuing the caller's trace from its
 * traceparent header (rss-converter sends one), named by route once routing
 * has resolved it.
 */
export const serverSpanMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  if (QUIET_PATHS.has(req.path)) {
    next();
    return;
  }
  const parent = propagation.extract(context.active(), req.headers);
  const span = tracer().startSpan(
    `${req.method} ${req.path}`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': req.method,
        'url.path': req.path,
      },
    },
    parent,
  );
  res.on('finish', () => {
    // On the error path express has already reset baseUrl by the time the
    // response finishes; the routes have no path params, so fall back to the
    // request path, which then is the route.
    const route = req.route?.path
      ? `${req.baseUrl ?? req.originalUrl.split('?')[0].replace(/\/[^/]*$/, '')}${req.route.path}`
      : undefined;
    if (route) {
      span.updateName(`${req.method} ${route}`);
      span.setAttribute('http.route', route);
    }
    span.setAttribute('http.response.status_code', res.statusCode);
    if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
  context.with(trace.setSpan(parent, span), next);
};

/** Coarse failure class, so failed renders can be grouped in queries. */
export const errorType = (err: any): string => {
  const msg = `${err?.message || ''}`;
  if (/ENOSPC|No space left/i.test(msg)) return 'no_space';
  if (/strict mode violation/i.test(msg)) return 'selector_multiple';
  if (err?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(msg))
    return 'timeout';
  if (/Failed to launch|browserType\.launch|spawn .* EAGAIN/i.test(msg))
    return 'launch';
  if (/net::ERR_/i.test(msg)) return 'navigation';
  return err?.name || 'error';
};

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
      if (
        /just a moment|attention required|access denied|are you a robot|captcha/i.test(
          title,
        )
      )
        span.setAttribute('browser.challenge', true);
    } catch {
      // Page gone or mid-navigation: totals above are still recorded.
    }
  };
};

export { failSpan };
