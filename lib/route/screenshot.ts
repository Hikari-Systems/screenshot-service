import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
  config,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { launchBrowser } from '../browser';

const { configString, configBoolean } = config;
const log = logging('routes:screenshot');

const router = express.Router();

router.post(
  '/html',
  express.json({ limit: configString('server:postLimit', '10mb') }),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const { height, width, html, transparent } = req.body as {
      height: string;
      width: string;
      html: string;
      transparent?: string;
    };

    log.debug(`Screenshot request: ${width}x${height} on supplied html`);
    if (configBoolean('log:showHtml', false)) {
      log.debug(`***Html: ${html}`);
    }

    try {
      const handle = await launchBrowser();
      try {
        const context = await handle.browser.newContext({
          viewport: { width: Number(width), height: Number(height) },
        });
        const page = await context.newPage();
        await page.setContent(html, { waitUntil: 'networkidle' });
        const screenshotBuffer = await page.screenshot({
          type: 'png',
          omitBackground: (transparent || 'true') === 'true',
        });
        res.set('Content-Type', 'image/png');
        res.status(200).send(screenshotBuffer);
      } finally {
        await handle.close();
      }
    } catch (err: any) {
      log.error('Error generating screenshot from html', err);
      next(err);
    }
  },
);

router.post(
  '/url',
  express.json(),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const { height, width, url, transparent } = req.body as {
      height: string;
      width: string;
      url: string;
      transparent?: string;
    };

    log.debug(`Screenshot request: ${width}x${height} for url: ${url}`);

    try {
      const handle = await launchBrowser();
      try {
        const context = await handle.browser.newContext({
          viewport: { width: Number(width), height: Number(height) },
        });
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'networkidle' });
        const screenshotBuffer = await page.screenshot({
          type: 'png',
          omitBackground: (transparent || 'true') === 'true',
        });
        res.set('Content-Type', 'image/png');
        res.status(200).send(screenshotBuffer);
      } finally {
        await handle.close();
      }
    } catch (err: any) {
      log.error('Error generating screenshot from url', err);
      next(err);
    }
  },
);

export default router;
