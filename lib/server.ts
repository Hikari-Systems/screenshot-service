import express from 'express';
import onDeath from 'death';
import { config, logging, otel } from '@hikari-systems/hs.utils';
import {
  initTelemetry,
  serverSpanMiddleware,
  shutdownTelemetry,
} from './telemetry';
import routes from './index';
import { RenderOutcomeError } from './renderOutcome';
import { closeBrowserPool } from './browser';

const log = logging('server');

initTelemetry();

const app = express();
app.use(serverSpanMiddleware);
app.use(routes);
// Records a failed request's error on its server span, then passes it on.
app.use(otel.traceErrorMiddleware());
// A render that failed for a recognisable reason (challenge page, upstream
// HTTP error, selector timeout) answers with a short plain-text reason that
// callers can pass on; anything else goes to express's default handler.
app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (err instanceof RenderOutcomeError && !res.headersSent) {
      res.status(err.status).type('text/plain').send(err.message);
      return;
    }
    next(err);
  },
);

const port = parseInt(config.get('server:port') || '3000', 10);
const server = app.listen(port, async () => {
  log.debug(
    `Screenshot-service listening on port ${port}: go to http://localhost:${port}/`,
  );
});

onDeath(async () => {
  server.close();
  // The shared Chromium: closing it removes its scratch dir, and its process
  // tree must go for the event loop to drain.
  await closeBrowserPool().catch((e) =>
    log.warn(`closing the shared browser failed: ${e}`),
  );
  await shutdownTelemetry();
});
