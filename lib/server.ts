import express from 'express';
import onDeath from 'death';
import { config, logging } from '@hikari-systems/hs.utils';
import routes from './index';
import { startLightpanda, stopLightpanda } from './browser';

const log = logging('server');

const app = express();
app.use(routes);

const port = parseInt(config.get('server:port') || '3000', 10);

startLightpanda()
  .then(() => {
    const server = app.listen(port, () => {
      log.debug(
        `Screenshot-service listening on port ${port}: go to http://localhost:${port}/`,
      );
    });

    onDeath(() => {
      stopLightpanda();
      server.close();
    });
  })
  .catch((err: Error) => {
    log.error('Failed to start Lightpanda', err);
    process.exit(1);
  });
