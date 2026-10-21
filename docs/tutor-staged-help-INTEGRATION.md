# Staged-Help Tutor Policy — Integration Plan

Status: **SCAFFOLD, NOT SHIPPED.** `stagedHelpPolicy.ts` is a pure, unit-tested
state machine with zero imports from the live chat path. Nothing below has been
wired. Research basis: the 2025 PNAS field study — unrestricted AI help raises
assisted scores while lowering later unassisted exam performance; the policy's
primary metric is therefore **unassisted performance on a comparable problem,
never in-session success**.

## 1. Exact integration point (verified in code)

The tutor system prompt is assembled in one place:

| What | Where |
|---|---|
| Prompt assembly in the live tutor loop | `src/services/langchain/langchain-chat-service.ts:177` — inside `LangChainChatService.streamChat()`: `const systemPrompt = this._getSystemPromptForMode(config.mode);` |
| Prompt injection into the LLM chain | same file, `:191` — `{ system_prompt: systemPrompt, input }` into the `ChatPromptTemplate` |
| Mode → prompt lookup | same file, `:155` `_getSystemPromptForMode()` → `openaiService.getSystemPrompt(safeMode)` (`src/services/openai/openaiService.ts:1130`, backed by the `SYSTEM_PROMPTS` map at `:39`) |
| Live callers of the loop | `src/controllers/chat-controller.ts:132` and `:249` (`langchainService.streamChat(...)`); `mode` is read from the request body at `:97` |

### Wiring sketch (do NOT apply yet)

In `chat-controller.ts`, around each `streamChat` call site:

1. Load or create the session's `TutorPolicyState` (keyed by
   `userId + conversationId` + concept, see §5).
2. Classify the incoming user turn into a `TutorEvent` (§4).
3. `const action = nextTutorAction(state, event)` — keep
   `action.nextState` for persistence and `action.measures` for the event log.
4. In `streamChat`, prepend the fragment when the flag is on:

```ts
// langchain-chat-service.ts:177 — FUTURE shape, not applied
const systemPrompt = [
  this._getSystemPromptForMode(config.mode),
  config.tutorInstruction, // set by the controller from action.tutorInstruction
].filter(Boolean).join('\n\n');
```

`LangChainChatConfig` gains an optional `tutorInstruction?: string` — the
controller computes it, so the service stays policy-agnostic.

## 2. Feature flag (repo's Remote Config pattern)

The repo reads Firebase Remote Config **client-side** with in-code defaults and
named predicates — see `expo/src/services/remoteConfig.ts`
(`REMOTE_CONFIG_DEFAULTS` at `:19`, `fetchAndActivate` at `:126`,
`getBoolean` at `:155`, and helpers like `areAdsEnabled()` /
`isHardPaywall()` at `:200-209`, with per-platform gating such as
`feature_ads_android` defaulting to `false`).

Follow it exactly:

- Key: `staged_help_mode` ∈ `'off' | 'scaffold'` (default `'off'`), plus a
  `staged_help_android` boolean defaulting to `false` (mirrors
  `feature_ads_android`).
- Named helper: `isStagedHelpEnabled()` in `remoteConfig.ts`.
- Client passes `tutorPolicy: 'staged'` on the chat request body (same channel
  as the existing `mode` field, `chat-controller.ts:97`); **the backend
  enforces the policy regardless** — the flag gates the UI (hint/answer
  buttons) and rollout pacing, not correctness.

Known gap (human decision D3): the backend has no Firebase Admin Remote Config
access today. For true server-authoritative rollout, either accept
client-declared mode for the pilot, or add an Admin-SDK RC fetch in the
controller.

## 3. Rollout steps

1. **Land the scaffold** (this PR): policy + tests, unwired. CI green.
2. **Shadow mode**: wire steps 1–3 above but only log `action.measures`; send
   the unchanged prompt. This calibrates event classification (§4) against real
   traffic with zero user risk.
3. **Flag on, internal accounts only** (`staged_help_mode: 'scaffold'` via RC
   targeting) — the hint/answer UI buttons appear and the policy prompt goes
   live for opted-in staff.
4. **Staged % rollout**: 5% → 25% → 50% → 100%, hash-bucketed on `userId`,
   holdout stays on the current prompt for the full period.
5. **Kill switch**: set `staged_help_mode: 'off'` — RC propagates; the code
   path degrades to today's behaviour (state rows simply stop advancing).

## 4. Event classification (integration gap to close)

`STUDENT_MESSAGE(submissionText)` maps 1:1 to a chat turn.
`REQUEST_HINT` / `REQUEST_ANSWER` need a client surface (two buttons in the AI
helper composer) — classification from free text alone is a non-goal;
`isGenuineAttemptText()` already filters bail-outs like "just give me the
answer" inside `STUDENT_MESSAGE`.
`CONFIRMED_UNDERSTANDING` / `FAILED_CHECK` are tutor verdicts on the check
question: cheapest v1 is a small LLM-judge call (structured output: confirmed |
failed) run on the student's check reply before the next `streamChat`.

## 5. Measurement plan

**Primary metric — unassisted performance on a comparable problem.**

- **Definition**: after `masteryConfirmed` (or ESCALATED → comparable task),
  the next genuine attempt on a *different but comparable* problem for the same
  `conceptId`, with `answerRevealed` false at attempt time — exactly what
  `MeasurementRecord.unassistedAttempt` plus the `COMPARABLE_PROBLEM_LOCKED`
  guard are built to guarantee.
- **Comparable problem source**: same `conceptId`, matched difficulty tier.
  Concept binding is not free today — chat sessions are not concept-scoped, so
  integration must derive `conceptId` from the conversation's course context
  (human decision D1).
- **Success on the comparable problem**: first-attempt correctness, judged by
  the existing grading path for that problem type (quiz/assignment grading), or
  the same LLM-judge used for checks as a v1 approximation.
- **Bucketing**: hash `studentId` into `staged` vs `holdout` (50/50 during
  rollout). Compare, per concept and aggregated:
  - primary: unassisted-first-attempt success rate on comparable problems
    within 7 days of the original session;
  - guardrail diagnostics from `measures`: how often `REQUEST_ANSWER` is
    refused (`stageFrom === stageTo` records), hints-to-check-pass
    distribution, failed-check rate, session length deltas.
- **Storage**: `MeasurementRecord` is plain data on purpose. Persist one row
  per event (new collection, see D2). The refusal rows are the cheapest early
  signal that the scaffold is fighting real student intent.

## 6. Human decisions needed before shipping

| # | Decision |
|---|---|
| D1 | How `conceptId` is derived for a chat session (sessions are not concept-scoped today). Needed for "comparable problem" and all bucketing. |
| D2 | New Prisma model (e.g. `TutorPolicyEvent`) for `MeasurementRecord`, or reuse an existing events/analytics collection. Deliberately not created in this scaffold. |
| D3 | Server-authoritative flag: accept client-declared `tutorPolicy` for the pilot vs adding Firebase Admin RC to the backend. |
| D4 | `escalateAfterFailedChecks` default is 1 (matches the PNAS-mitigation intent: full explanation only after attempt + hint + failed check). Product may prefer 2. |
| D5 | Should ESCALATED still be rate-limited (cap full explanations per student/day)? Currently unrestricted once unlocked; the study's harm came from volume of full answers. |
| D6 | Does a hint disqualify an attempt from `unassistedAttempt`? Current semantics: no (only full-answer reveal does). Tightening the definition reduces measured lift. |
| D7 | UI surface for `REQUEST_HINT` / `REQUEST_ANSWER` buttons in the AI helper composer (expo + web-app parity). |

## 7. What remains to ship

- D1–D7 above; persistence for state + measures; LLM-judge for check verdicts;
  UI buttons; RC keys; controller wiring at `chat-controller.ts:132/:249` with
  the `tutorInstruction` pass-through in `LangChainChatConfig`;
  dashboard/metric queries for the primary metric; shadow-mode soak before any
  prompt change ships.
