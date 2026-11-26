import express from 'express';
import onDeath from 'death';
import { config, logging, otel } from '@hikari-systems/hs.utils';
import {
  initTelemetry,
  serverSpanMiddleware,
  shutdownTelemetry,
} from './telemetry';
import routes from './index';

const log = logging('server');

initTelemetry();

const app = express();
app.use(serverSpanMiddleware);
app.use(routes);
// Records a failed request's error on its server span, then passes it on.
app.use(otel.traceErrorMiddleware());

const port = parseInt(config.get('server:port') || '3000', 10);
const server = app.listen(port, async () => {
  log.debug(
    `Screenshot-service listening on port ${port}: go to http://localhost:${port}/`,
  );
});

onDeath(() => {
  server.close();
  shutdownTelemetry();
});
