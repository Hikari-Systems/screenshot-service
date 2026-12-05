import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
  config,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { throttleHost, withBrowser, withPage } from '../browser';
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
      // The shared browser, with a plain context (no stealth UA/init script:
      // the HTML is ours, not a site's), closed whatever happens.
      const screenshotBuffer = await withBrowser(undefined, async (browser) => {
        const context = await browser.newContext({
          viewport: { width: Number(width), height: Number(height) },
        });
        try {
          const page = await context.newPage();
          await page.setContent(html, { waitUntil: 'networkidle' });
          return await page.screenshot({
            type: 'png',
            omitBackground: (transparent || 'true') === 'true',
          });
        } finally {
          await context.close().catch(() => {});
        }
      });

      res.set('Content-Type', 'image/png');
      return res.status(200).send(screenshotBuffer);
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
        async (span) =>
          withPage(
            span,
            {
              viewport: { width: Number(width), height: Number(height) },
              // A PNG needs its images and fonts; only trackers go.
              block: 'trackers',
            },
            async (page) => {
              const finish = observePage(page, span);
              try {
                await page.goto(url, { waitUntil: 'networkidle' });
                return await page.screenshot({
                  type: 'png',
                  omitBackground: (transparent || 'true') === 'true',
                });
              } finally {
                await finish();
              }
            },
          ),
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
