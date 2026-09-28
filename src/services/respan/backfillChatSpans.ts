// src/services/respan/backfillChatSpans.ts
/**
 * One-off backfill: exports stored tutor-chat history into Respan as
 * historical spans via the manual Spans API (POST /api/request-logs/bulk/).
 *
 * Two sources, both READ-ONLY:
 *  1. Legacy `messages` collection (Mar 2025 – May 2026, ~3.5k rows) — proper
 *     `user`/`assistant` roles; each assistant turn is paired with the user
 *     message(s) that preceded it.
 *  2. New `Message` collection (Jun 2026+, ~300 rows) — roles were never set
 *     (everything is "user"), but counts per conversation are even and
 *     alternate prompt/reply, so turns are paired positionally.
 *
 * Prompts/responses/timestamps are real. Token counts and true latency were
 * never stored: latency is approximated from the message gap, tokens omitted,
 * and the model is the current configured one (marked inferred).
 *
 * Usage (see package.json `respan:backfill`):
 *   npm run respan:backfill               # DRY RUN — counts only
 *   npm run respan:backfill -- --commit   # actually sends to Respan
 *   npm run respan:backfill -- --commit --reset   # ignore resume state
 *
 * Resume state is kept in .respan-backfill-state.json (last processed
 * message id per source) so an interrupted run continues where it stopped.
 */
import prisma from "@/config/db/prisma";
import fs from "fs";
import path from "path";

const STATE_FILE = path.resolve(__dirname, "../../../.respan-backfill-state.json");
const BULK_URL = "https://api.respan.ai/api/request-logs/bulk/";
const BATCH_SIZE = 100; // spans per bulk POST
const BATCH_DELAY_MS = 250;
const MAX_PAIR_GAP_MS = 10 * 60 * 1000; // >10min gap = not a reply pair

const args = process.argv.slice(2);
const COMMIT = args.includes("--commit");
const RESET = args.includes("--reset");

type SpanPayload = {
  model: string;
  prompt_messages: { role: string; content: string }[];
  completion_message: { role: string; content: string };
  timestamp: string;
  latency?: number;
  customer_identifier?: string;
  metadata: Record<string, unknown>;
};

const readState = (): Record<string, string> => {
  if (RESET) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
};

const writeState = (state: Record<string, string>) => {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
};

/**
 * Yields spans from one message table. `positional` mode (new Message table,
 * broken roles) treats even-index messages as prompts and odd-index as
 * replies within each conversation; role mode pairs buffered user turns with
 * the assistant reply that follows.
 */
async function* iterateSpans(source: "legacy" | "v2", resumeId?: string) {
  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
  const table = source === "legacy" ? (prisma as any).messages : (prisma as any).message;
  const convTable =
    source === "legacy" ? (prisma as any).conversations : (prisma as any).conversation;
  const positional = source === "v2";

  let cursor: { id: string } | undefined;
  let skippedPastResume = !resumeId;
  // conversationId → pairing state
  const pending = new Map<string, { contents: string[]; firstAt: Date }>();
  const indexInConv = new Map<string, number>();
  const convUserCache = new Map<string, string>();

  const userIdOf = async (conversationId: string): Promise<string> => {
    let userId = convUserCache.get(conversationId);
    if (userId === undefined) {
      const c = await convTable.findUnique({
        where: { id: conversationId },
        select: { userId: true },
      });
      userId = c?.userId ?? "unknown";
      convUserCache.set(conversationId, userId);
    }
    return userId;
  };

  while (true) {
    const batch: any[] = await table.findMany({
      orderBy: [{ conversationId: "asc" }, { timestamp: "asc" }, { id: "asc" }],
      take: 1000,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    if (batch.length === 0) return;
    cursor = { id: batch[batch.length - 1].id };

    for (const msg of batch) {
      if (!skippedPastResume) {
        if (msg.id === resumeId) skippedPastResume = true;
        continue;
      }

      if (positional) {
        // New table: every row is role "user" but rows alternate
        // prompt/reply within a conversation.
        const idx = indexInConv.get(msg.conversationId) ?? 0;
        indexInConv.set(msg.conversationId, idx + 1);
        if (idx % 2 === 0) {
          pending.set(msg.conversationId, { contents: [msg.content], firstAt: msg.timestamp });
          continue;
        }
        const buffered = pending.get(msg.conversationId);
        const gapMs = msg.timestamp.getTime() - (buffered?.firstAt ?? msg.timestamp).getTime();
        yield {
          span: {
            model,
            prompt_messages: buffered
              ? buffered.contents.map((content) => ({ role: "user", content }))
              : [],
            completion_message: { role: "assistant", content: msg.content },
            timestamp: msg.timestamp.toISOString(),
            latency:
              gapMs > 0 && gapMs < MAX_PAIR_GAP_MS ? gapMs / 1000 : undefined,
            customer_identifier: await userIdOf(msg.conversationId),
            metadata: {
              source: "backfill-v2",
              conversationId: msg.conversationId,
              messageId: msg.id,
              model_inferred: true,
              context_omitted: true,
              roles_positional: true,
            },
          } satisfies SpanPayload,
          lastId: msg.id,
        };
        pending.delete(msg.conversationId);
        continue;
      }

      // Legacy table: real roles.
      if (msg.role === "user") {
        const entry = pending.get(msg.conversationId) ?? { contents: [], firstAt: msg.timestamp };
        entry.contents.push(msg.content);
        pending.set(msg.conversationId, entry);
        continue;
      }
      if (msg.role === "assistant") {
        const buffered = pending.get(msg.conversationId);
        const gapMs = msg.timestamp.getTime() - (buffered?.firstAt ?? msg.timestamp).getTime();
        yield {
          span: {
            model,
            prompt_messages: buffered
              ? buffered.contents.map((content) => ({ role: "user", content }))
              : [],
            completion_message: { role: "assistant", content: msg.content },
            timestamp: msg.timestamp.toISOString(),
            latency: gapMs > 0 && gapMs < MAX_PAIR_GAP_MS ? gapMs / 1000 : undefined,
            customer_identifier: await userIdOf(msg.conversationId),
            metadata: {
              source: "backfill-legacy",
              conversationId: msg.conversationId,
              messageId: msg.id,
              model_inferred: true,
              context_omitted: true,
            },
          } satisfies SpanPayload,
          lastId: msg.id,
        };
        pending.delete(msg.conversationId);
      }
    }
  }
}

async function main() {
  const apiKey = process.env.RESPAN_API_KEY;
  if (!apiKey) {
    console.error("[backfill] RESPAN_API_KEY not set — nothing to do.");
    process.exit(1);
  }

  const legacyTotal = await (prisma as any).messages.count({ where: { role: "assistant" } });
  const v2Total = await prisma.message.count();
  console.log(
    `[backfill] legacy: ${legacyTotal} assistant msgs | v2: ${v2Total} msgs (positional) | mode: ${COMMIT ? "COMMIT" : "DRY RUN"}`
  );

  const state = readState();

  for (const source of ["legacy", "v2"] as const) {
    if (state[source]) console.log(`[backfill] ${source}: resuming after ${state[source]}`);
    let sent = 0;
    let batch: SpanPayload[] = [];
    let lastId = state[source];

    const flush = async (final = false) => {
      if (batch.length === 0) return;
      if (COMMIT) {
        const res = await fetch(BULK_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ logs: batch }),
        });
        const body: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          console.error(`[backfill] ${source} HTTP ${res.status} — aborting. Body:`, body);
          process.exit(1);
        }
        if (body?.error_count > 0) {
          console.warn(
            `[backfill] ${source} batch accepted with ${body.error_count} errors:`,
            JSON.stringify(body.errors)?.slice(0, 500)
          );
        }
        if (lastId) {
          state[source] = lastId;
          writeState(state);
        }
      }
      sent += batch.length;
      console.log(
        `[backfill] ${source}: ${COMMIT ? "sent" : "would send"} ${sent} spans${final ? " — done" : ""}`
      );
      batch = [];
      if (COMMIT && !final) await new Promise((r) => setTimeout(r, BATCH_DELAY_MS));
    };

    for await (const { span, lastId: id } of iterateSpans(source, state[source])) {
      lastId = id;
      batch.push(span);
      if (batch.length >= BATCH_SIZE) await flush();
    }
    await flush(true);
    if (COMMIT && lastId && lastId !== state[source]) {
      state[source] = lastId;
      writeState(state);
    }
  }

  console.log(
    `[backfill] complete${COMMIT ? " — exported to Respan" : " (dry run — use --commit to send)"}`
  );
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("[backfill] FAILED:", e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
