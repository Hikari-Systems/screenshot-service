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

// ---------------------------------------------------------------------------
// One long-lived browser shared by every render, instead of a Chromium launch
// per request (p50 273ms, p99 923ms each). A request leases the browser, makes
// its own BrowserContext on it and closes that context when done; it never
// closes the browser.
//
// - Launched lazily, by one in-flight launch promise however many requests
//   arrive at once.
// - Replaced when it disconnects (crash) and recycled after `maxRenders`
//   renders or `maxAgeMs`: new leases go to a fresh browser, the old one is
//   closed once its last lease is released (drain).
// - `maxConcurrent` leases at a time; the rest queue (FIFO), never rejected.
//
// Kept free of Playwright and hs.utils so it can be tested with a fake
// launcher (__tests__/browserPool.ts).
// ---------------------------------------------------------------------------

/** What the pool needs of a browser (Playwright's Browser fits). */
export interface PoolBrowser {
  close(): Promise<void>;
  isConnected(): boolean;
  on(event: 'disconnected', listener: () => void): unknown;
}

export interface BrowserPoolOptions<B extends PoolBrowser> {
  launch: () => Promise<B>;
  /** Renders on one browser before it is recycled; 0 = no limit. */
  maxRenders: number;
  /** Age (ms) after which a browser is recycled; 0 = no limit. */
  maxAgeMs: number;
  /** Leases held at once; further acquires wait. */
  maxConcurrent: number;
  now?: () => number;
  onError?: (message: string, err: unknown) => void;
}

export interface Lease<B> {
  browser: B;
  /** False for the lease that triggered (or waited on) this browser's launch. */
  reused: boolean;
  /** This lease's render number on the browser, from 1. */
  rendersOnBrowser: number;
  /** ms spent waiting for a concurrency slot. */
  queuedMs: number;
  /** Give the slot back; idempotent. Close your context first. */
  release: () => Promise<void>;
}

interface Entry<B> {
  browser: B;
  launchedAt: number;
  renders: number;
  inFlight: number;
  retired: boolean;
  closing?: Promise<void>;
}

/** FIFO counting semaphore: queues past `max`, never rejects. */
export interface Semaphore {
  acquire(): Promise<void>;
  release(): void;
  readonly inUse: number;
  readonly queued: number;
}

export const semaphore = (max: number): Semaphore => {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire: () => {
      if (active < max) {
        active += 1;
        return Promise.resolve();
      }
      // The slot is handed over directly by release(): active stays put.
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    release: () => {
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    },
    get inUse() {
      return active;
    },
    get queued() {
      return waiters.length;
    },
  };
};

export class BrowserPool<B extends PoolBrowser> {
  private current?: Entry<B>;

  private launching?: Promise<Entry<B>>;

  private readonly entries = new Set<Entry<B>>();

  private readonly slots: Semaphore;

  private readonly now: () => number;

  private closed = false;

  /** Number of launches so far (for tests and logs). */
  launches = 0;

  constructor(private readonly opts: BrowserPoolOptions<B>) {
    this.slots = semaphore(Math.max(1, opts.maxConcurrent));
    this.now = opts.now ?? Date.now;
  }

  get inFlight(): number {
    return this.slots.inUse;
  }

  get queued(): number {
    return this.slots.queued;
  }

  async acquire(): Promise<Lease<B>> {
    if (this.closed) throw new Error('browser pool is closed');
    const queuedAt = this.now();
    await this.slots.acquire();
    const queuedMs = this.now() - queuedAt;
    let entry: Entry<B>;
    let launched: boolean;
    try {
      ({ entry, launched } = await this.entry());
    } catch (e) {
      this.slots.release();
      throw e;
    }
    entry.renders += 1;
    entry.inFlight += 1;
    let released = false;
    return {
      browser: entry.browser,
      reused: !launched,
      rendersOnBrowser: entry.renders,
      queuedMs,
      release: async () => {
        if (released) return;
        released = true;
        entry.inFlight -= 1;
        this.slots.release();
        if (entry.retired && entry.inFlight === 0) await this.closeEntry(entry);
      },
    };
  }

  /** Close every browser (shutdown). In-flight renders fail. */
  async close(): Promise<void> {
    this.closed = true;
    const pending = this.launching;
    if (pending) await pending.catch(() => undefined);
    this.current = undefined;
    await Promise.all([...this.entries].map((e) => this.closeEntry(e)));
  }

  private expired(e: Entry<B>): boolean {
    const { maxRenders, maxAgeMs } = this.opts;
    return (
      (maxRenders > 0 && e.renders >= maxRenders) ||
      (maxAgeMs > 0 && this.now() - e.launchedAt >= maxAgeMs)
    );
  }

  private async entry(): Promise<{ entry: Entry<B>; launched: boolean }> {
    const cur = this.current;
    if (cur && !cur.retired && cur.browser.isConnected() && !this.expired(cur))
      return { entry: cur, launched: false };
    if (cur) this.retire(cur);
    // Someone else's launch: this lease paid for it too, so not "reused".
    if (this.launching) return { entry: await this.launching, launched: true };
    this.launching = this.launch().finally(() => {
      this.launching = undefined;
    });
    return { entry: await this.launching, launched: true };
  }

  private async launch(): Promise<Entry<B>> {
    this.launches += 1;
    const browser = await this.opts.launch();
    const entry: Entry<B> = {
      browser,
      launchedAt: this.now(),
      renders: 0,
      inFlight: 0,
      retired: false,
    };
    this.entries.add(entry);
    // A crash: stop handing it out, and close it (a no-op on a dead browser,
    // but it lets Playwright and launchBrowser's cleanup finish) once its
    // leases are back.
    browser.on('disconnected', () => this.retire(entry));
    if (this.closed) {
      // close() ran while we were launching.
      this.retire(entry);
      throw new Error('browser pool is closed');
    }
    this.current = entry;
    return entry;
  }

  private retire(entry: Entry<B>): void {
    if (this.current === entry) this.current = undefined;
    if (entry.retired) return;
    // eslint-disable-next-line no-param-reassign
    entry.retired = true;
    if (entry.inFlight === 0) this.closeEntry(entry);
  }

  private closeEntry(entry: Entry<B>): Promise<void> {
    if (!entry.closing) {
      // eslint-disable-next-line no-param-reassign
      entry.retired = true;
      // eslint-disable-next-line no-param-reassign
      entry.closing = entry.browser
        .close()
        .catch((e) => this.opts.onError?.('closing browser failed', e))
        .finally(() => {
          this.entries.delete(entry);
        });
    }
    return entry.closing;
  }
}
