/**
 * Create a Developer API partner and its first key through the admin API.
 *
 *   ADMIN_API_KEY=... npx tsx scripts/developer-partner.ts "BrightPath Academy" \
 *     --email dev@brightpath.com --country US --origin https://brightpath.com \
 *     --billing credits --expires-days 90 [--base https://backend.learnrithm.com]
 *
 * The API key is printed ONCE here and stored only as a hash on the server.
 */
const args = process.argv.slice(2);
const name = args[0];
const flag = (key: string): string | undefined => {
  const i = args.indexOf(`--${key}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main(): Promise<void> {
  const adminKey = process.env.ADMIN_API_KEY;
  if (!name || name.startsWith('--') || !adminKey) {
    console.error('Usage: ADMIN_API_KEY=... npx tsx scripts/developer-partner.ts "<name>" [--email] [--country] [--origin] [--billing free|credits] [--expires-days N] [--base URL]');
    process.exit(1);
  }
  const base = (flag('base') || 'https://backend.learnrithm.com').replace(/\/$/, '');
  const body: Record<string, unknown> = { name };
  if (flag('email')) body.email = flag('email');
  if (flag('country')) body.country = flag('country');
  if (flag('origin')) body.allowedOrigins = [flag('origin')];
  if (flag('billing')) body.billingMode = flag('billing');
  if (flag('expires-days')) body.key = { expires_in_days: Number(flag('expires-days')) };

  const res = await fetch(`${base}/developers/admin/partners`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as any;
  if (!res.ok) {
    console.error(`Failed (${res.status}):`, JSON.stringify(json));
    process.exit(1);
  }
  console.log(`Partner:  ${json.partner.name} (${json.partner.id})`);
  console.log(`Billing:  ${json.partner.billing_mode}`);
  console.log(`Expires:  ${json.api_key.expires_at ?? 'never'}`);
  console.log(`\nAPI key (shown once, send it to the partner over a secure channel):\n${json.api_key.key}`);
}

void main();
