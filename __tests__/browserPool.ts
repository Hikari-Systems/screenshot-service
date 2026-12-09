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

import { BrowserPool, PoolBrowser, semaphore } from '../lib/browserPool';

class FakeBrowser implements PoolBrowser {
  connected = true;

  closed = 0;

  private listeners: Array<() => void> = [];

  constructor(readonly id: number) {}

  isConnected() {
    return this.connected;
  }

  on(_event: 'disconnected', listener: () => void) {
    this.listeners.push(listener);
    return this;
  }

  async close() {
    this.closed += 1;
    this.crash();
  }

  crash() {
    if (!this.connected) return;
    this.connected = false;
    this.listeners.forEach((l) => l());
  }
}

const setup = (
  opts: Partial<{
    maxRenders: number;
    maxAgeMs: number;
    maxConcurrent: number;
    launchDelayMs: number;
  }> = {},
) => {
  const browsers: FakeBrowser[] = [];
  let clock = 0;
  const pool = new BrowserPool<FakeBrowser>({
    launch: async () => {
      if (opts.launchDelayMs)
        await new Promise((r) => {
          setTimeout(r, opts.launchDelayMs);
        });
      const b = new FakeBrowser(browsers.length);
      browsers.push(b);
      return b;
    },
    maxRenders: opts.maxRenders ?? 0,
    maxAgeMs: opts.maxAgeMs ?? 0,
    maxConcurrent: opts.maxConcurrent ?? 4,
    now: () => clock,
  });
  return {
    pool,
    browsers,
    tick: (ms: number) => {
      clock += ms;
    },
  };
};

const flush = () =>
  new Promise((r) => {
    setImmediate(r);
  });

describe('BrowserPool', () => {
  it('launches once for N sequential acquires', async () => {
    const { pool, browsers } = setup();
    const leases = [];
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const lease = await pool.acquire();
      leases.push({ reused: lease.reused, n: lease.rendersOnBrowser });
      // eslint-disable-next-line no-await-in-loop
      await lease.release();
    }
    expect(pool.launches).toBe(1);
    expect(browsers[0].closed).toBe(0);
    expect(leases.map((l) => l.reused)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(leases.map((l) => l.n)).toEqual([1, 2, 3, 4, 5]);
  });

  it('launches once when concurrent acquires race the first launch', async () => {
    const { pool } = setup({ launchDelayMs: 10 });
    const leases = await Promise.all([
      pool.acquire(),
      pool.acquire(),
      pool.acquire(),
    ]);
    expect(pool.launches).toBe(1);
    expect(new Set(leases.map((l) => l.browser)).size).toBe(1);
    await Promise.all(leases.map((l) => l.release()));
  });

  it('relaunches after the browser disconnects', async () => {
    const { pool, browsers } = setup();
    const a = await pool.acquire();
    await a.release();
    browsers[0].crash();
    const b = await pool.acquire();
    expect(pool.launches).toBe(2);
    expect(b.browser).toBe(browsers[1]);
    expect(b.reused).toBe(false);
    await b.release();
  });

  it('closes a crashed browser once its in-flight lease is released', async () => {
    const { pool, browsers } = setup();
    const a = await pool.acquire();
    browsers[0].connected = false; // crash without the event yet
    const b = await pool.acquire(); // goes to a new browser
    expect(b.browser).toBe(browsers[1]);
    await a.release();
    await flush();
    expect(browsers[0].closed).toBe(1);
    await b.release();
  });

  it('recycles after maxRenders, draining the old browser', async () => {
    const { pool, browsers } = setup({ maxRenders: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    expect(b.browser).toBe(browsers[0]);
    // Third render goes to a fresh browser while a and b are in flight.
    const c = await pool.acquire();
    expect(c.browser).toBe(browsers[1]);
    expect(browsers[0].closed).toBe(0);
    await a.release();
    expect(browsers[0].closed).toBe(0);
    await b.release();
    expect(browsers[0].closed).toBe(1);
    expect(browsers[1].closed).toBe(0);
    await c.release();
  });

  it('recycles after maxAgeMs', async () => {
    const { pool, browsers, tick } = setup({ maxAgeMs: 1000 });
    await (await pool.acquire()).release();
    tick(999);
    await (await pool.acquire()).release();
    expect(pool.launches).toBe(1);
    tick(1);
    const lease = await pool.acquire();
    expect(pool.launches).toBe(2);
    expect(lease.browser).toBe(browsers[1]);
    await flush();
    expect(browsers[0].closed).toBe(1);
    await lease.release();
  });

  it('caps concurrent leases, queueing the rest', async () => {
    const { pool } = setup({ maxConcurrent: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    let got: unknown;
    const pending = pool.acquire().then((l) => {
      got = l;
      return l;
    });
    await flush();
    expect(got).toBeUndefined();
    expect(pool.inFlight).toBe(2);
    expect(pool.queued).toBe(1);
    await a.release();
    const c = await pending;
    expect(got).toBe(c);
    expect(pool.inFlight).toBe(2);
    await a.release(); // idempotent: doesn't free a second slot
    expect(pool.inFlight).toBe(2);
    await b.release();
    await c.release();
    expect(pool.inFlight).toBe(0);
  });

  it('frees the slot when the launch fails, and retries next time', async () => {
    let fail = true;
    const pool = new BrowserPool<FakeBrowser>({
      launch: async () => {
        if (fail) throw new Error('launch failed');
        return new FakeBrowser(1);
      },
      maxRenders: 0,
      maxAgeMs: 0,
      maxConcurrent: 1,
    });
    await expect(pool.acquire()).rejects.toThrow('launch failed');
    expect(pool.inFlight).toBe(0);
    fail = false;
    const lease = await pool.acquire();
    expect(lease.browser.id).toBe(1);
    await lease.release();
  });

  it('close() closes every browser and refuses new leases', async () => {
    const { pool, browsers } = setup({ maxRenders: 1 });
    const a = await pool.acquire();
    const b = await pool.acquire(); // second browser, a's is retired
    await pool.close();
    expect(browsers.map((x) => x.closed)).toEqual([1, 1]);
    await expect(pool.acquire()).rejects.toThrow('closed');
    await a.release();
    await b.release();
    expect(browsers.map((x) => x.closed)).toEqual([1, 1]);
  });
});

describe('semaphore', () => {
  it('hands slots over in FIFO order', async () => {
    const s = semaphore(1);
    const order: number[] = [];
    await s.acquire();
    const p1 = s.acquire().then(() => order.push(1));
    const p2 = s.acquire().then(() => order.push(2));
    s.release();
    await p1;
    s.release();
    await p2;
    expect(order).toEqual([1, 2]);
    s.release();
    expect(s.inUse).toBe(0);
  });
});
