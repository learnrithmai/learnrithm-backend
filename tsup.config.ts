import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/**/*.ts', '!src/**/*.new', '!src/**/*.test.ts'],
  format: ['cjs'],
  dts: false, // Disabling type declarations to prevent memory issues
  sourcemap: true,
  clean: true,
  minify: false,
  skipNodeModulesBundle: true,
  target: 'esnext',
  outDir: 'dist',
  onSuccess: 'echo Build completed successfully!',
  esbuildOptions: (options) => {
    // Ignore YAML and YML files that are used by swagger but not imported as modules
    options.loader = {
      ...options.loader,
      '.yaml': 'empty',
      '.yml': 'empty',
    };
  },
});
