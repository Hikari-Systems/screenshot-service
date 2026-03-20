import { createServer } from 'net';
import type { AddressInfo } from 'net';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { logging } from '@hikari-systems/hs.utils';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';

const log = logging('browser');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export interface BrowserHandle {
  browser: Browser;
  close(): Promise<void>;
}

export async function launchBrowser(): Promise<BrowserHandle> {
  const port = await getFreePort();
  const { lightpanda } = await import('@lightpanda/browser');
  const proc: ChildProcessWithoutNullStreams = await lightpanda.serve({
    host: '127.0.0.1',
    port,
  });
  log.debug(`Lightpanda started on port ${port} (pid: ${proc.pid})`);

  const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}`);

  return {
    browser,
    async close() {
      await browser.close();
      proc.kill();
      log.debug(`Lightpanda stopped (pid: ${proc.pid})`);
    },
  };
}
