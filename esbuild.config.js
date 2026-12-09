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

/* eslint-disable @typescript-eslint/no-var-requires */
const { build } = require('esbuild');
const path = require('path');

build({
  entryPoints: ['es5/server.js'],
  bundle: true,
  platform: 'node',
  outfile: 'dist/server.bundle.js',
  external: [
    // Node built-ins
    'fs',
    'path',
    'os',
    'http',
    'https',
    'stream',
    'crypto',
    'zlib',
    'util',
    'events',
    'child_process',
    'url',
    'net',
    'tls',
    'readline',
    'dns',
    'cluster',
    'module',
    'assert',
    'buffer',
    'console',
    'constants',
    'domain',
    'process',
    // 'punycode',
    'querystring',
    'repl',
    'string_decoder',
    'timers',
    'tty',
    'v8',
    'vm',
    'worker_threads',
    'playwright-core',
    // An optional dependency of together-ai (via hs.utils) for checking
    // parquet uploads, loaded lazily and never on this service's paths.
    'parquetjs',
  ],
  sourcemap: true,
  target: 'node16',
  plugins: [
    {
      name: 'null-punycode',
      setup(build) {
        build.onResolve({ filter: /^punycode$/ }, (args) => ({
          path: path.resolve(__dirname, 'dist/null-module.js'),
        }));
      },
    },
  ],
}).catch(() => process.exit(1));
