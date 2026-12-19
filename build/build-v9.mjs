import { build } from 'esbuild';
await build({
  entryPoints: ['src/v9/entry.mjs'],
  outfile: 'src/v9.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: ['node18'],
  external: ['ethers', 'ws'],
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'info',
});
