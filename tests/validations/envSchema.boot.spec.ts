/**
 * Regression tests: JWT_SECRET is required at boot — no default.
 *
 * envSchema previously defaulted JWT_SECRET to a known-plaintext literal, so
 * a deployment that missed the variable booted successfully and verified (and
 * minted) tokens under a public key (rsift appraisal finding "Known-plaintext
 * fallback secrets in environment validation"). Boot must now fail fast.
 *
 * Production provisioning was verified before removing the default:
 * `wrangler secret list` shows JWT_SECRET on the deployed Worker and
 * FORWARD_ENV in cloudflare/container.ts forwards it into the container.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const probe = path.join(here, 'fixtures', 'envBootProbe.ts');
const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');

function runBootProbe(env: Record<string, string | undefined>) {
  const clean: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    // ALLOWED_ORIGINS is the other schema-required var (no default); give the
    // probe a valid value so JWT_SECRET is the variable under test.
    ALLOWED_ORIGINS: 'http://localhost:19006',
    ...env,
  };
  // Drop explicitly-undefined keys so they are truly absent from the child env.
  for (const key of Object.keys(clean)) {
    if (clean[key] === undefined) delete clean[key];
  }
  return spawnSync(tsxBin, [probe], { cwd: repoRoot, env: clean, encoding: 'utf8', timeout: 120_000 });
}

describe('boot-time env validation', () => {
  // Each case spawns a real child process (tsx + full env parse); under a
  // loaded parallel suite that can take >10s, so give these a generous
  // per-test timeout instead of the 5s default.
  it('fails boot when JWT_SECRET is absent', { timeout: 120_000 }, () => {
    const res = runBootProbe({});
    expect(res.status, `expected non-zero exit, got stdout=${res.stdout} stderr=${res.stderr}`).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('JWT_SECRET');
  });

  it('fails boot when JWT_SECRET is an empty string', { timeout: 120_000 }, () => {
    const res = runBootProbe({ JWT_SECRET: '' });
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain('JWT_SECRET');
  });

  it('boots clean when JWT_SECRET is provided (positive control)', { timeout: 120_000 }, () => {
    const res = runBootProbe({ JWT_SECRET: 'test-only-boot-secret-for-probe' });
    expect(res.status, `expected exit 0, got stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('ENV_BOOT_OK');
  });
});
