# Frontend: Eliminate Duplicate Requests

**Date:** 2026-08-02
**Severity:** High — backend is seeing every request duplicated 2-4×, causing extra DB load, log noise, and latent-feeling API responses.
**Backend mitigations already deployed:** GET coalescing middleware (`requestDedup.ts`), 30s TTL user-lookup cache in `frontendSessionAuth.ts`, dev-only debug logging.

---

## Problem

The Learnrithm backend logs show each API call arriving **2–4 times within milliseconds**. Investigation confirmed the backend is **not** double-firing — the duplication originates from the frontend. The backend now coalesces concurrent identical GETs into a single DB query, but the network round-trips still happen. Eliminate them at the source for real latency wins.

## Root Causes (diagnosed)

1. **React `<StrictMode>` double-invokes effects in development** — `useEffect` fires twice, causing every `fetch`/`useSWR`/`useQuery` inside an effect to run twice. This is _dev-only_ but explains a lot of noise.
2. **No request deduplication / caching layer** — raw `fetch()` calls (especially in `.tsx` components and utility functions) have no built-in cache, so sibling components that need the same data each fire their own request.
3. **Multiple pollers / intervals** — progress, notification, and analytics endpoints are polled on independent timers with no shared state, so they often overlap.
4. **Missing `keepPreviousData` / `revalidateIfStale`** — route transitions re-trigger all fetches instead of showing cached data and silently refreshing.

## Required Fixes

### 1. Migrate ad-hoc `fetch` calls to SWR or React Query

Any component that currently calls `fetch` inside a `useEffect` or via a bespoke hook should be migrated to **SWR** (preferred — lighter) or **React Query**. Both automatically deduplicate concurrent identical requests.

```tsx
// ❌ Before — fires once per mount, no dedup
useEffect(() => {
  fetch(`/api/v2/course/dashboard`).then(setData);
}, []);

// ✅ After — SWR deduplicates, caches, revalidates
import useSWR from 'swr';

const { data, error } = useSWR('/api/v2/course/dashboard', fetcher);
```

**Key SWR options to enable globally** (in `_app.tsx` or a provider):

```tsx
<SWRConfig value={{
  revalidateIfStale: false,      // don't re-run on focus/mount if fresh
  revalidateOnFocus: false,      // avoid focus-triggered refetch storms
  dedupingInterval: 5000,        // 5s dedup window
  keepPreviousData: true,        // smooth route transitions
}}>
```

### 2. Prefer the dashboard endpoint

Use `/api/v2/course/dashboard` (aggregated) instead of firing separate requests for courses, progress, and notifications. This single call replaces 3–5 individual requests.

### 3. Centralize pollers

Move all `setInterval`-based polling (progress, notifications, analytics) into a **single, centrally-managed poller** that batches requests and avoids overlap.

```tsx
// ✅ One central poller, debounced and gated by visibility
const isVisible = usePageVisibility();
useInterval(() => {
  if (!isVisible) return; // pause when tab hidden
  mutate('/api/v2/course/dashboard');
}, 30_000);
```

### 4. Handle StrictMode safely

In development, `<StrictMode>` double-invokes effects. This is expected and SWR/React Query handle it gracefully (their dedup window absorbs the second call). But any **raw `fetch` or `setTimeout`/`setInterval`** persistence effect must have a proper cleanup:

```tsx
useEffect(() => {
  const controller = new AbortController();
  fetchData({ signal: controller.signal });
  return () => controller.abort(); // ✅ cleanup cancels the duplicate
}, []);
```

### 5. Idempotency for mutations

For create/update endpoints, add a **request ID** header so the backend `dedupMutation` middleware (5s window, returns 409) can deduplicate. Even better, generate the ID client-side and pass it in the body so retries during a flaky network don't create duplicates:

```tsx
const requestId = crypto.randomUUID();
await fetch('/api/v2/course/generate-course', {
  method: 'POST',
  body: JSON.stringify({ ...payload, _requestId: requestId }),
});
```

## Acceptance Criteria

- [ ] No `useEffect` contains a raw `fetch()` call without an AbortController cleanup.
- [ ] All GET data fetching goes through SWR or React Query with deduplication enabled.
- [ ] No more than one active poller per data domain (progress, notifications, analytics).
- [ ] Network tab shows a single request per user action, not 2–4 duplicates.
- [ ] The aggregated `/course/dashboard` endpoint is used in preference to multiple individual calls.

## Backend Safety Net (already deployed)

| Layer                                   | What it does                                                                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestDedupMiddleware` (server.ts)    | Coalesces concurrent identical GETs; only the first fires the handler, the rest share the response.                                                |
| `getCachedUser()` (frontendSessionAuth) | 30s TTL cache for `prisma.user.findUnique` — the DB lookup on every authed request is now amortized.                                               |
| `dedupMutation` middleware              | Optional per-route wrapper that blocks identical POST/PUT/DELETE within 5s (returns 409). Available to mount on create-course, generate-quiz, etc. |
| Dev logging                             | All `console.log` in auth middleware is now gated behind `isDev`; prod logs are silent on the happy path.                                          |

These mitigate impact but do not eliminate wasted network round-trips. The frontend fixes above are the real fix.
