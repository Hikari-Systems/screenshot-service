import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { createPage, launchBrowser, throttleHost } from '../browser';

const log = logging('routes:htmlDom');

const router = express.Router();

router.post(
  '/url',
  express.json(),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const { url, waitForCss, filterCss, waitUntil, timeoutMs } = req.body as {
      url: string;
      waitForCss?: string;
      filterCss?: string;
      // Playwright navigation wait strategy. Defaults to 'networkidle' for
      // backward compatibility, but callers can pass 'domcontentloaded'/'load'
      // for pages whose background traffic never lets the network go idle.
      waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
      timeoutMs?: number;
    };

    const goWaitUntil = waitUntil || 'networkidle';

    log.debug(
      `HTML DOM request for url: ${url} filterCss: ${filterCss} waitForCss: ${waitForCss} waitUntil: ${goWaitUntil}`,
    );

    try {
      await throttleHost(url);
      const browser = await launchBrowser();
      const { page } = await createPage(browser);
      try {
        await page.goto(url, {
          waitUntil: goWaitUntil,
          ...(timeoutMs && timeoutMs > 0 ? { timeout: timeoutMs } : {}),
        });
      } catch (navErr: any) {
        // Some pages never reach the requested wait state (e.g. continuous
        // background requests prevent 'networkidle'). Return whatever has
        // loaded rather than failing the whole request.
        log.warn(
          `goto wait '${goWaitUntil}' did not settle for ${url}: ${navErr?.message}`,
        );
      }
      if (waitForCss && waitForCss.trim() !== '') {
        await page.waitForSelector(waitForCss, { state: 'visible' });
      }

      let htmlDom: string;
      if (filterCss && filterCss.trim() !== '') {
        htmlDom = await page.locator(filterCss).evaluate((el) => el.innerHTML);
      } else {
        htmlDom = await page.content();
      }

      await browser.close();

      res.set('Content-Type', 'text/html');
      return res.status(200).send(htmlDom);
    } catch (err: any) {
      log.error('Error generating HTML DOM from url', err);
      return next(err);
    }
  },
);

export default router;
