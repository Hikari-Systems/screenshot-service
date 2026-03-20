import type { ChildProcessWithoutNullStreams } from 'child_process';
import { logging } from '@hikari-systems/hs.utils';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';

const log = logging('browser');

const LIGHTPANDA_HOST = '127.0.0.1';
const LIGHTPANDA_PORT = 9222;

let proc: ChildProcessWithoutNullStreams | null = null;

export async function startLightpanda(): Promise<void> {
  log.debug('Starting Lightpanda CDP server...');
  const { lightpanda } = await import('@lightpanda/browser');
  proc = await lightpanda.serve({
    host: LIGHTPANDA_HOST,
    port: LIGHTPANDA_PORT,
  });
  log.debug(`Lightpanda CDP server started (pid: ${proc.pid})`);
}

export function stopLightpanda(): void {
  if (proc) {
    proc.kill();
    proc = null;
    log.debug('Lightpanda CDP server stopped');
  }
}

export async function connectBrowser(): Promise<Browser> {
  return chromium.connectOverCDP(`ws://${LIGHTPANDA_HOST}:${LIGHTPANDA_PORT}`);
}
