# Learnrithm AI for Developers

Add the Learnrithm AI tutor (Kito) to your app. You get a chat API, a drop-in
chat widget, and your usage: tokens, cost, logs and per-student numbers.

Base URL: `https://api.learnrithm.com` · Machine-readable guide for AI
coding agents: `/llms.txt`

## 1. Three lines

```bash
npm i learnrithm
```

```js
import Learnrithm from 'learnrithm';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });
```

`user` is any stable id for the student in your app. Pass
`{ id, email, name }` instead if you want to see names and emails in your usage.

Not on Node? It is one HTTP call:

```bash
curl https://api.learnrithm.com/v1/chat \
  -H "Authorization: Bearer $LEARNRITHM_API_KEY" -H "Content-Type: application/json" \
  -d '{"message":"What is photosynthesis?","user":"student_42"}'
```

## 2. Keep your key safe

- Your key starts with `lrn_live_`. It is shown **once** when it is created.
- Use it on your **server** only. A request that comes from a browser with a
  secret key is refused, and you should revoke that key.
- Keys can have an expiry date; ask for one when the key is created.
- Lost or leaked a key? Tell us and we revoke it at once.

## 3. Chat

`POST /v1/chat`

| Field | |
|---|---|
| `message` | One question (string). Or use `messages`. |
| `messages` | A conversation: `[{ "role": "user" \| "assistant", "content": "…" }]`. Up to 20, the last one from the user. |
| `user` | Required. A string id, or `{ "id", "email"?, "name"? }`. (`user_id` also works.) |
| `session_id` | Optional id of yours. Kito saves the conversation under it, so later calls send only the new `message`. |
| `level` | Optional. The student's level or exam: `"JAMB"`, `"WAEC"`, `"NECO"`, `"POST-UTME"`, `"Grade 8"`… |
| `weak_topics` | Optional list of topics the student finds hard. Remembered per student. |
| `context` | Optional. What the student is looking at, e.g. `"Grade 8 biology: photosynthesis"`. |
| `stream` | `true` to receive the answer as it is written (Server-Sent Events). |
| `max_tokens` | Optional, 16–800 (default 500). |

Response: `{ id, reply, session_id, suggested_topics, weak_topics, model, usage: { prompt_tokens, completion_tokens, total_tokens }, cost_usd }`.

How Kito teaches: when a student names a topic they find hard, Kito breaks it
into small steps, teaches one, and asks a check question before moving on.
`suggested_topics` are up to three things worth studying next. `weak_topics`
is the student's full list: what you sent plus what Kito picked up when the
student said they were struggling.

```js
const turn = await kito.ask("I'm weak in photosynthesis, teach me", { user: 'student_42', session: 'sess_abc', level: 'JAMB' });
await kito.ask('It happens in the chloroplast?', { user: 'student_42', session: 'sess_abc' });
```

| | |
|---|---|
| `GET /v1/sessions/ID` | The saved messages of a conversation |
| `DELETE /v1/sessions/ID` | Forget a conversation |
| `GET /v1/weak-topics/USER` | Topics the student finds hard, with where each came from |
| `DELETE /v1/weak-topics/USER` | `{ "topic": "…" }` removes one; no body clears the list |

Saved conversations are kept for 30 days after their last message.

Streaming events: `{"type":"delta","text":"…"}` repeated, then
`{"type":"done", "usage":…, "cost_usd":…}`. With the SDK:

```js
for await (const text of kito.stream('Explain fractions', { user: 'student_42' })) process.stdout.write(text);
```

## 3b. Notes to questions, scoring, and the learning engine

```js
// A student's notes become practice questions, each tagged with the concept it tests
const set = await kito.createQuestions({ file: pdfBuffer, filename: 'notes.pdf' }, { user: 'student_42', questions: 10, level: 'JAMB' });

// Score their answers: explanations come back, and mastery is updated
const result = await kito.submitAnswers('student_42', [{ question_id: set.questions[0].id, answer: 'B' }]);

// Results from your own tests count too
await kito.recordResults('student_42', [{ concept: 'Quadratic equations', correct: false, choices: 4 }]);

// What the student has learned, still remembers, and should do next
const m = await kito.mastery('student_42');
```

| | |
|---|---|
| `POST /v1/documents` | Multipart `file` (PDF, DOCX, TXT, MD) or JSON `text`, with `user`, `num_questions` (1–30), `difficulty`, `level`, `topic`. Returns the questions. Only the extracted text is kept, never the file. `POST /v1/upload` is the same |
| `GET /v1/questions?document_id=ID` | The questions again |
| `POST /v1/attempts` | `{ user, answers: [{ question_id, answer }] }`. An answer can be a letter, an index or the option text. Returns score, per-question explanation, updated concepts and the next step |
| `POST /v1/evidence` | Results from your own tests: `{ user, results: [{ concept, correct or score, difficulty?, choices?, at? }] }` |
| `GET /v1/users/ID/mastery` | Per concept: `mastery`, `learned`, `retention`, `spaced_days`, `next_review_at`, `review_due`, `status`. Plus `summary`, `next_step`, `weak_concepts`, `strengths`, `review_due` |
| `GET /v1/insights` | All your students: hardest concepts, students needing help, reviews due |
| `POST /v1/courses` | Have a course written for a student from `topic`, `document_id` or `text`. Answers `202` at once; poll the course |
| `GET /v1/courses/ID` | The course: `status` (`generating`, `ready`, `failed`), modules, lessons with `content`, `key_points` and a `check` question, and `progress` |
| `GET /v1/courses?user=ID` | A student's courses |
| `POST /v1/courses/ID/progress` | `{ lesson_id, completed?, answer? }` marks a lesson done; `answer` scores the check question into mastery |
| `DELETE /v1/courses/ID` | Delete a course |
| `POST /v1/flashcards`, `GET /v1/flashcards/due?user=ID`, `POST /v1/flashcards/cards/ID/review` | Flashcards from notes or a topic; due cards come from the mastery model; reviews feed it |
| `POST /v1/snap` | A photo of a question in, steps and answer out (read by `deepseek-flash` on DeepSeek; set `DEVELOPER_API_VISION_MODEL` to use another) |
| `POST /v1/exams`, `POST /v1/exams/ID/submit`, `GET /v1/exams/ID` | A timed paper from the partner's questions; answers withheld until hand-in |
| `POST /v1/study-plans`, `GET /v1/study-plans/ID/today`, `POST /v1/study-plans/ID/tasks/TASK` | A spaced day-by-day plan to an exam date |
| `GET /v1/users/ID/streak` | Days in a row the student has studied; `at_risk` when today is not counted yet |
| `POST /v1/users/ID/streak/check-in` | Count today for learning done elsewhere; optional `timezone` |
| `POST /v1/assignments` | Give a document's questions to up to 500 students, with an optional `due_at` |
| `GET /v1/assignments/ID`, `GET /v1/assignments?user=ID` | Status and score per student |
| `POST /v1/assignments/ID/submissions` | A student's answers, once; feeds mastery |
| `GET /v1/users/ID/notifications`, `GET /v1/notifications` | What is worth telling a student now. The partner sends it |

Mastery is not a quiz percentage. One right answer is about 0.55 (it might be
a guess), cramming in one sitting is capped, "mastered" needs correct answers
on three separate days, and what is not practised fades until a review brings
it back. The reasoning and sources are in
[`learning-engine.md`](learning-engine.md).

Concepts a student keeps getting wrong are added to their weak topics, so
Kito teaches them in chat without you doing anything.

## 4. Drop-in widget (no UI work)

On your server, make a one-hour token for the signed-in student:

```js
const { token } = await kito.createWidgetToken({ id: 'student_42', name: 'Ada' });
```

In your page:

```html
<script src="https://api.learnrithm.com/widget.js" data-token="TOKEN" data-color="#4f46e5"></script>
```

Optional attributes: `data-title`, `data-position="left"`. From JavaScript:
`Learnrithm.init({ token })`, `Learnrithm.open()`, `Learnrithm.close()`, `Learnrithm.destroy()` (on sign-out). Listen
for `learnrithm:token-expired` on `window` to fetch a fresh token.

The widget only works on the sites registered for your account. Try it at
`/demo`.

## 5. Your numbers

| | |
|---|---|
| `GET /v1/usage?days=30` | Messages, tokens and cost per day |
| `GET /v1/logs?limit=50&user=ID&before=TIME` | Every request: student, tokens, cost, latency, question and answer |
| `GET /v1/users?sort=recent\|cost\|messages` | Per student: email, name, messages, tokens, cost |
| `GET /v1/users/ID` | One student and their recent requests |
| `GET /v1/balance` | API credits and top-ups |
| `POST /v1/billing/checkout` `{ "amount": 2000 }` | The same, in your own currency (`topup.currency` on the balance, or send `currency`). Converted to dollars of credit at the day's rate |
| `POST /v1/billing/checkout` `{ "amount_usd": 20 }` | Returns a `checkout_url` to pay. No fixed minimum on Paystack (about ₦100); $1 on Polar; up to $5,000. `GET /v1/balance` gives `min_topup_usd` |
| `video` on answers | Questions, marked answers, exam reviews, course lessons and snap answers carry `video`: `{ id, title, channel, url, embed_url, thumbnail }` or `null`. Send `"videos": false` to leave them out |
| `GET /v1/webhook`, `POST /v1/webhook` `{ url, events }`, `POST /v1/webhook/test`, `POST /v1/webhook/rotate`, `DELETE /v1/webhook` | Set up the webhook with an API key: the address, which events to receive (`"*"` for all), a test event, a new secret. The owner is emailed when a key changes the address |
| `GET /v1/errors` | Requests of yours that the API refused (code, message, route, student, request id), newest first, with a count per code. `days`, `limit`, `before`, `code` |
| `GET /v1/billing/receipts/:id` | The PDF receipt of one payment (`id` is the transaction id from the balance, where `receipt` is true) |
| `GET /v1/me` | Your account and limits |

Logs are kept for 30 days. Ask us to switch off message text in logs if you
only want the numbers.

## 6. Limits and errors

Each account has a daily message limit and a per-student daily limit; `/me`
shows yours. Errors are always `{ "error": { "code", "message" } }`:

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `user_required`, `conversation_too_long` |
| 401 | `invalid_api_key`, `api_key_expired`, `api_key_revoked` |
| 402 | `insufficient_credits` |
| 403 | `secret_key_in_browser`, `account_disabled`, `ip_not_allowed` |
| 429 | `rate_limited`, `end_user_daily_limit`, `daily_limit`, `too_many_concurrent_requests` |
| 502 / 503 | `upstream_error` (retry once), `service_daily_limit`, `service_unavailable` |

Kito is a study helper: its answers are learning support, not professional advice.
