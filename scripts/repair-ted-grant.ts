/**
 * Repair: grant Ted Lattis the Pro he paid for on Aug 10, 2026.
 *
 * WHAT HAPPENED (proven via WebhookEvent + RC REST API):
 *   - Ted signed in with GOOGLE on a fresh install → the OAuth flow never
 *     called Purchases.logIn() → his RevenueCat SDK stayed ANONYMOUS.
 *   - He bought the yearly (product 000003, $34.99 USD) on the anonymous
 *     subscriber $RCAnonymousID:70f414cf458545d9bdb00ebd1242ebd5
 *     (entitlement `pro`, expires 2027-08-10T20:53:12Z — still ACTIVE).
 *   - The webhook carried no usable id/email → no user matched → his account
 *     (ted**@theproductcounsel.com) never got isPro → "free tier limit".
 *
 * THE REPAIR (mirrors the webhook INITIAL_PURCHASE grant exactly):
 *   1. Alias the anonymous RC subscriber to his real user id — future RC
 *      events (Aug 2027 renewal) then resolve to his account.
 *   2. Write the user row: isPro, subscription fields, entitlements.
 *
 * DRY RUN by default — pass --run to execute the writes.
 * Never prints the API key.
 */
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const RUN = process.argv.includes("--run");
const ANON_RC_ID = "$RCAnonymousID:70f414cf458545d9bdb00ebd1242ebd5";
const USER_ID = "6a27270398bb6ffecafaa8ac"; // Ted Lattis — the ACTIVE account

function readEnvKey(name: string): string | null {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(new RegExp(`^\\s*${name}\\s*=\\s*"?([^"\\r\\n]*)"?`));
    if (m) return m[1] || null;
  }
  return null;
}

async function rc(path: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
  const key = readEnvKey("REVENUECAT_API_KEY");
  if (!key) throw new Error("REVENUECAT_API_KEY not found in backend/.env");
  const res = await fetch(`https://api.revenuecat.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`RC ${method} /${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

interface RcSubscriber {
  subscriber: {
    entitlements: Record<string, { expires_date?: string; product_identifier?: string }>;
  };
}

async function ensureAlias(): Promise<void> {
  try {
    await rc(`subscribers/${encodeURIComponent(ANON_RC_ID)}/alias`, "POST", { new_app_user_id: USER_ID });
    console.log("RC alias created: anonymous subscriber now resolves to the user id");
  } catch (err) {
    // An existing alias returns 200/409 depending on state — warn, don't abort:
    // the DB grant below is the critical half.
    console.warn(`RC alias warning (continuing): ${err instanceof Error ? err.message : err}`);
  }
}

async function main() {
  console.log(`Mode: ${RUN ? "⚠️  RUN — writes will execute" : "DRY RUN (pass --run to execute)"}\n`);

  // 1. Verify the entitlement is real and still active.
  const sub = (await rc(`subscribers/${encodeURIComponent(ANON_RC_ID)}`, "GET")) as unknown as RcSubscriber;
  const pro = sub.subscriber.entitlements?.pro;
  if (!pro) throw new Error("No `pro` entitlement on the anonymous subscriber — aborting");
  const expiresAt = pro.expires_date ? new Date(pro.expires_date) : null;
  const active = !expiresAt || expiresAt.getTime() > Date.now();
  console.log(`RC entitlement: product=${pro.product_identifier} expires=${expiresAt?.toISOString() ?? "lifetime"} active=${active}`);
  if (!active) throw new Error("Entitlement is EXPIRED — nothing to grant");

  // 2. Verify the target user and current state.
  const user = await prisma.user.findUnique({
    where: { id: USER_ID },
    select: { id: true, email: true, name: true, isPro: true, plan: true, revenuecatUserId: true, subscriptionExpiresAt: true },
  });
  if (!user) throw new Error(`User ${USER_ID} not found — aborting`);
  console.log(`User: ${user.name} (${user.email.replace(/(.{3}).*(@.*)/, "$1***$2")}) isPro=${user.isPro} plan=${user.plan}`);
  if (user.isPro === true && user.subscriptionExpiresAt && user.subscriptionExpiresAt.getTime() > Date.now()) {
    console.log("User is ALREADY pro with a future expiry — skipping the DB write, ensuring the RC alias only");
    await ensureAlias();
    return;
  }

  const grant = {
    isPro: true,
    subscriptionStatus: "active",
    subscriptionPlan: pro.product_identifier ?? "000003",
    subscriptionExpiresAt: expiresAt,
    subscriptionPurchasedAt: new Date("2026-08-10T20:53:21Z"),
    revenuecatEntitlements: ["pro"],
    // His own id, NOT the anonymous one — future identified webhooks (post
    // OAuth-identify fix) match user.id directly; the alias keeps the old
    // anonymous id resolving here too.
    revenuecatUserId: USER_ID,
    plan: "charged_yearly",
  };
  console.log("Grant payload:", JSON.stringify(grant, (k, v) => (v instanceof Date ? v.toISOString() : v), 2));

  if (!RUN) {
    console.log("\nDRY RUN — no writes performed. Re-run with --run to apply.");
    return;
  }

  // 3. Alias the anonymous RC subscriber → his user id (idempotent in RC).
  //    NOTE: RC's alias endpoint takes snake_case `new_app_user_id`.
  await ensureAlias();

  // 4. Write the grant.

  // 4. Write the grant.
  await prisma.user.update({ where: { id: USER_ID }, data: grant });
  console.log("User row updated ✅");

  // 5. Verify end-to-end: entitlement visible under his id + row reads pro.
  const verifySub = (await rc(`subscribers/${encodeURIComponent(USER_ID)}`, "GET")) as unknown as RcSubscriber;
  const verifyPro = verifySub.subscriber.entitlements?.pro;
  const verifyUser = await prisma.user.findUnique({ where: { id: USER_ID }, select: { isPro: true, subscriptionExpiresAt: true } });
  console.log(`\nVERIFY: RC entitlement under his id: pro=${!!verifyPro} expires=${verifyPro?.expires_date ?? "?"}`);
  console.log(`VERIFY: DB isPro=${verifyUser?.isPro} expires=${verifyUser?.subscriptionExpiresAt?.toISOString() ?? null}`);
  console.log(`\nDone — Ted has Pro until ${expiresAt?.toISOString()}. He should force-close and reopen the app (or just retry course creation) to pick it up.`);
}

main()
  .catch((e) => {
    console.error("Repair failed:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
