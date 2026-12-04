import { defineConfig } from 'tsup';

export default defineConfig({
  // index: the standalone server; vercel: the same API as a Vercel Function
  entry: ['src/index.ts', 'src/vercel.ts'],
  format: ['esm'],
  target: 'node22',
  outDir: 'dist',
  clean: true,
  // the shared workspace package ships TypeScript source, so bundle it in
  noExternal: ['@sft/shared'],
});
