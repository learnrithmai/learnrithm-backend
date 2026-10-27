import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // Scope to this checkout's own suites only. Without an explicit include,
    // vitest also collects every git worktree under .worktrees/ (other
    // branches with their own tests + alias expectations), which doubles the
    // file count (236 vs ~125), inflates collect time by minutes, and
    // reports mass failures that do not belong to this tree.
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    // dd stabilization: the real-Mongo e2e suites (avatar ledger, quiz
    // journeys) legitimately run multi-second journeys and only breach the
    // 5s default when the suite runs 12-wide on a loaded machine. 20s keeps
    // genuine hangs visible without flagging load-induced timeouts.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // Cap worker parallelism: forks x NODE_OPTIONS heap (4096MB) on an 8GB
    // machine (with a local mongod running) OOMs at the default parallelism —
    // at 4 forks a worker was killed during teardown (ERR_IPC_CHANNEL_CLOSED
    // took the reporter down with it). 2 forks keeps the full run stable.
    poolOptions: { forks: { maxForks: 2, minForks: 1 } },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@controllers': path.resolve(__dirname, './src/controllers'),
      '@middleware': path.resolve(__dirname, './src/middleware'),
      '@routes': path.resolve(__dirname, './src/routes'),
      '@utils': path.resolve(__dirname, './src/utils'),
      '@models': path.resolve(__dirname, './src/models'),
      '@services': path.resolve(__dirname, './src/services'),
      '@config': path.resolve(__dirname, './src/config'),
      '@types': path.resolve(__dirname, './src/types'),
      '@validations': path.resolve(__dirname, './src/validations'),
    },
  },
});
