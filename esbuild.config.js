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
