// End-to-end test for POST /api/v2/subscriptions/verify (the blank-screen endpoint).
// Logs in as a real user, then calls /verify with the JWT and reports timing.
//
// Usage (creds stay on your machine, not in the file):
//   TEST_EMAIL='you@example.com' TEST_PASSWORD='...' node test_verify.cjs
//
// Or pass a token directly to skip login:
//   TEST_TOKEN='eyJ...' node test_verify.cjs

const API = 'https://backend.learnrithm.com/api/v2';
const email = process.env.TEST_EMAIL;
const password = process.env.TEST_PASSWORD;
const tokenArg = process.env.TEST_TOKEN;

function verdict(ms) {
  return ms < 1500
    ? `✅ FAST (${ms}ms) — index fix is working end-to-end.`
    : ms < 5000
      ? `🟡 OK-ish (${ms}ms).`
      : `🔴 SLOW (${ms}ms) — still hanging, investigate.`;
}

(async () => {
  try {
    let token = tokenArg;

    if (!token) {
      if (!email || !password) {
        console.error('Set TEST_EMAIL + TEST_PASSWORD (or TEST_TOKEN) env vars.');
        process.exit(1);
      }
      console.log(`Logging in as ${email} ...`);
      const tLogin = Date.now();
      const loginRes = await fetch(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, method: 'normal' }),
      });
      console.log(`  login: HTTP ${loginRes.status} in ${Date.now() - tLogin}ms`);
      if (!loginRes.ok) {
        console.log('  login body:', (await loginRes.text()).slice(0, 300));
        throw new Error('login failed');
      }
      const body = await loginRes.json();
      token = body?.userData?.tokens?.access?.token || body?.tokens?.access?.token || body?.token || body?.accessToken || body?.user?.token;
      if (!token) {
        console.log('  login response (no token found):', JSON.stringify(body).slice(0, 300));
        throw new Error('no access token in login response');
      }
    }

    console.log('\nPOST /subscriptions/verify (authed) ...');
    const t = Date.now();
    const res = await fetch(`${API}/subscriptions/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    });
    const ms = Date.now() - t;
    const text = await res.text();
    console.log(`  verify: HTTP ${res.status} in ${ms}ms`);
    console.log('  body:', text.slice(0, 600));
    console.log('\n' + verdict(ms));
  } catch (e) {
    console.error('FAILED:', e.message);
    process.exit(1);
  }
})();
