import {
  LocalNextFunction,
  LocalRequest,
  LocalResponse,
  logging,
} from '@hikari-systems/hs.utils';
import express from 'express';
import { launchBrowser } from '../browser';

const log = logging('routes:htmlDom');

const router = express.Router();

router.post(
  '/url',
  express.json(),
  express.urlencoded({ extended: true }),
  async (req: LocalRequest, res: LocalResponse, next: LocalNextFunction) => {
    const { url, waitForCss, filterCss } = req.body as {
      url: string;
      waitForCss: string;
      filterCss: string;
    };

    log.debug(
      `HTML DOM request for url: ${url} filterCss: ${filterCss} waitForCss: ${waitForCss}`,
    );

    try {
      const handle = await launchBrowser();
      try {
        const context = await handle.browser.newContext();
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'networkidle' });
        if (waitForCss.trim() !== '') {
          await page.waitForSelector(waitForCss, { state: 'visible' });
        }

        let htmlDom: string;
        if (filterCss && filterCss.trim() !== '') {
          htmlDom = await page
            .locator(filterCss)
            .evaluate((el) => el.innerHTML);
        } else {
          htmlDom = await page.content();
        }

        res.set('Content-Type', 'text/html');
        res.status(200).send(htmlDom);
      } finally {
        await handle.close();
      }
    } catch (err: any) {
      log.error('Error generating HTML DOM from url', err);
      next(err);
    }
  },
);

export default router;
