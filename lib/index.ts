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

import { config, logging, timingMiddleware } from '@hikari-systems/hs.utils';
import express from 'express';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'path';
import screenshotRoutes from './route/screenshot';
import htmlDomRoutes from './route/htmlDom';

const log = logging('index');
const { configInteger } = config;

const app = express.Router();

// Liveness. Also fails once the scratch filesystem (os.tmpdir(), the /tmp
// tmpfs in the stack) is fuller than healthcheck:tmpMaxUsedPercent (env
// healthcheck__tmpMaxUsedPercent; 0 disables): Chromium can't launch on a full
// /tmp, but the server itself stays up, so without this the container would
// report healthy while every render 500s. Unhealthy lets the runtime restart
// the container, which gives it a fresh tmpfs.
app.get('/healthcheck', async (_req, res) => {
  const maxUsedPercent = configInteger('healthcheck:tmpMaxUsedPercent', 90);
  if (maxUsedPercent > 0) {
    try {
      const fs = await statfs(tmpdir());
      const usedPercent =
        fs.blocks > 0 ? (100 * (fs.blocks - fs.bavail)) / fs.blocks : 0;
      if (usedPercent >= maxUsedPercent) {
        log.warn(
          `healthcheck failing: ${tmpdir()} is ${usedPercent.toFixed(1)}% full (limit ${maxUsedPercent}%)`,
        );
        res.status(503).send(`${tmpdir()} ${usedPercent.toFixed(1)}% full`);
        return;
      }
    } catch (e) {
      log.warn(`healthcheck could not stat ${tmpdir()}: ${e}`);
    }
  }
  res.status(200).send('OK');
});

app.use(timingMiddleware);
app.use('/api/screenshot', screenshotRoutes);
app.use('/api/htmlDom', htmlDomRoutes);

app.use('/test', express.static(path.join(__dirname, '../static')));

export default app;
