import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
  config,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { chromium } from 'playwright';
import { createPage, launchBrowser, throttleHost } from '../browser';
import { inSpan, observePage } from '../telemetry';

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
      const browser = await chromium.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-zygote',
          '--single-process',
        ],
      });
      try {
        const page = await browser.newPage({
          viewport: { width: Number(width), height: Number(height) },
        });
        await page.setContent(html, { waitUntil: 'networkidle' });
        const screenshotBuffer = await page.screenshot({
          type: 'png',
          omitBackground: (transparent || 'true') === 'true',
        });

        res.set('Content-Type', 'image/png');
        return res.status(200).send(screenshotBuffer);
      } finally {
        // Always close so the Chromium process tree can't leak on the error path.
        await browser.close().catch(() => {});
      }
    } catch (err: any) {
      log.error('Error generating screenshot from html', err);
      return next(err);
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
      await throttleHost(url);
      const screenshotBuffer = await inSpan(
        'browser.screenshot',
        { 'url.full': url, 'browser.viewport': `${width}x${height}` },
        async (span) => {
          const browser = await inSpan('browser.launch', {}, () =>
            launchBrowser(),
          );
          let finish: (() => Promise<void>) | undefined;
          try {
            const { page } = await createPage(browser, {
              viewport: { width: Number(width), height: Number(height) },
              // A PNG needs its images and fonts; only trackers go.
              block: 'trackers',
            });
            finish = observePage(page, span);
            await page.goto(url, { waitUntil: 'networkidle' });
            return await page.screenshot({
              type: 'png',
              omitBackground: (transparent || 'true') === 'true',
            });
          } finally {
            await finish?.();
            // Always close so the Chromium process tree can't leak on the error path.
            await browser.close().catch(() => {});
          }
        },
      );

      res.set('Content-Type', 'image/png');
      return res.status(200).send(screenshotBuffer);
    } catch (err: any) {
      log.error('Error generating screenshot from url', err);
      return next(err);
    }
  },
);

export default router;
