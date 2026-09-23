// One-off verification for the Telegram signup notifier (task #4).
// Runs the REAL service path: env read → 4s settle → Prisma re-fetch → count → Telegram send.
import { config } from 'dotenv';

config({ path: '.env.development.local' }); // DATABASE_URL (dev)
config({ path: '.env' }); // TELEGRAM_BOT_TOKEN / TELEGRAM_SIGNUP_CHAT_ID

async function main() {
  const { default: prisma } = await import('./src/config/db/prisma');
  const { notifyTelegramSignup } = await import('./src/services/telegramSignupNotifier');

  // Pick the most recent real user so formatting exercises actual data.
  const user = await prisma.user.findFirst({ orderBy: { createdAt: 'desc' } });
  if (!user) throw new Error('No users in dev DB');
  console.log(`[test] Firing real notify for existing user: ${user.email} (${user.id})`);

  // The service's settle-delay timer is unref'd (by design, for the real server);
  // a bare script's event loop would empty and exit early — hold it open here.
  const heartbeat = setInterval(() => {}, 1000);

  const result = await notifyTelegramSignup(user.id);
  clearInterval(heartbeat);
  console.log('[test] Result:', result);
  process.exit(result.sent ? 0 : 1);
}

main().catch((e) => {
  console.error('[test] FAILED:', e);
  process.exit(1);
});
