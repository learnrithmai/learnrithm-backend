/**
 * Per-request context (AsyncLocalStorage) + the live incident store.
 * The request id travels with every async hop so dependency failures deep in
 * a handler are attached to the request that caused them.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { IncidentStore, type DependencyHit, type ErrorRecord } from './incidents';

export interface RequestCtx { requestId: string; deps: DependencyHit[] }

export const requestContext = new AsyncLocalStorage<RequestCtx>();
export const incidentStore = new IncidentStore();

export function newRequestId(incoming?: string): string {
  if (incoming && /^[A-Za-z0-9._-]{8,64}$/.test(incoming)) return incoming;
  return `req_${randomBytes(9).toString('base64url')}`;
}

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

export function deploySha(): string | undefined {
  return (process.env.GIT_SHA || process.env.GITHUB_SHA || '').slice(0, 12) || undefined;
}

/** Store + log one record. Never throws. */
export function captureRecord(r: ErrorRecord): string | undefined {
  try {
    const inc = incidentStore.add(r);
    console.error('[incident]', inc.id, JSON.stringify(r));
    return inc.id;
  } catch {
    return undefined;
  }
}
