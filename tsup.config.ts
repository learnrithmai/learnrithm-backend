import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/**/*.ts', '!src/**/*.new', '!src/**/*.test.ts'],
  format: ['cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  minify: false,
  skipNodeModulesBundle: true,
  target: 'esnext',
  outDir: 'dist',
  onSuccess: 'echo Build completed successfully!',
});
