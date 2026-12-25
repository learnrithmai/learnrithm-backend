/**
 * api.learnrithm.com: the public front door of Learnrithm AI for Developers.
 *
 * A thin Worker that forwards ONLY the developer API to the backend Worker
 * (service binding, no public hop). Nothing else on the backend is reachable
 * from this hostname: not the learner app's routes, not /developers/admin.
 *
 *   /v1/...          -> /developers/v1/...          (chat, sessions, usage, logs…)
 *   /dashboard/...   -> /developers/dashboard/...   (the dashboard site's API)
 *   /widget.js, /widget/...  /llms.txt  /demo  /billing/...
 *
 * The long form (/developers/v1/…) is accepted too, because the widget's own
 * pages link to each other with those paths.
 *
 * It adds no auth of its own: keys, caps and limits are enforced by the
 * backend exactly as before. Streaming responses pass straight through.
 */
const ALLOWED = [/^\/v1(\/|$)/, /^\/dashboard(\/|$)/, /^\/widget\.js$/, /^\/widget\//, /^\/llms\.txt$/, /^\/demo$/, /^\/billing\//];

/** The backend path for a public path, or null when it must not be forwarded. */
export function backendPath(pathname) {
  // Refuse anything that is not a plain path, so encoded tricks cannot dodge the list.
  if (!/^\/[A-Za-z0-9._~\-/@:+]*$/.test(pathname) || pathname.includes('..') || pathname.includes('//')) return null;
  const rest = pathname.startsWith('/developers/') ? pathname.slice('/developers'.length) : pathname;
  return ALLOWED.some((rule) => rule.test(rest)) ? `/developers${rest}` : null;
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/') {
      return json(200, { name: 'Learnrithm AI for Developers', docs: 'https://api.learnrithm.com/llms.txt', dashboard: 'https://developers.learnrithm.com' });
    }
    const path = backendPath(url.pathname);
    if (!path) return json(404, { error: { code: 'not_found', message: 'No such endpoint. See https://api.learnrithm.com/llms.txt' } });
    const target = new URL(path + url.search, 'https://backend.learnrithm.com');
    const headers = new Headers(request.headers);
    // The backend tells its own monitor probes apart by this header; never let a caller set it.
    headers.delete('x-learnrithm-monitor-probe');
    headers.set('x-forwarded-host', url.host);
    // Copy the request (method, body stream) onto the backend URL, then swap in the cleaned headers.
    return env.BACKEND.fetch(new Request(new Request(target, request), { headers, redirect: 'manual' }));
  },
};
