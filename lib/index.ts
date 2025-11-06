// import { config, logging } from '@hikari-systems/hs.utils';
import { timingMiddleware } from '@hikari-systems/hs.utils';
import express from 'express';
import path from 'path';
import screenshotRoutes from './route/screenshot';
import htmlDomRoutes from './route/htmlDom';

// const log = logging('index');

const app = express.Router();

// root healthcheck is deprecated
app.get('/healthcheck', (_req, res) => res.status(200).send('OK'));

app.use(timingMiddleware);
app.use('/api/screenshot', screenshotRoutes);
app.use('/api/htmlDom', htmlDomRoutes);

app.use('/test', express.static(path.join(__dirname, '../static')));

export default app;
