# Learnrithm AI for Developers

Add the Learnrithm AI tutor (Kito) to your app. You get a chat API, a drop-in
chat widget, and your usage: tokens, cost, logs and per-student numbers.

Base URL: `https://backend.learnrithm.com` · Machine-readable guide for AI
coding agents: `/developers/llms.txt`

## 1. Three lines

```bash
npm i learnrithmai
```

```js
import Learnrithm from 'learnrithmai';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });
```

`user` is any stable id for the student in your app. Pass
`{ id, email, name }` instead if you want to see names and emails in your usage.

Not on Node? It is one HTTP call:

```bash
curl https://backend.learnrithm.com/developers/v1/chat \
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

`POST /developers/v1/chat`

| Field | |
|---|---|
| `message` | One question (string). Or use `messages`. |
| `messages` | A conversation: `[{ "role": "user" \| "assistant", "content": "…" }]`. Up to 20, the last one from the user. |
| `user` | Required. A string id, or `{ "id", "email"?, "name"? }`. |
| `context` | Optional. What the student is looking at, e.g. `"Grade 8 biology: photosynthesis"`. |
| `stream` | `true` to receive the answer as it is written (Server-Sent Events). |
| `max_tokens` | Optional, 16–800 (default 500). |

Response: `{ id, reply, model, usage: { prompt_tokens, completion_tokens, total_tokens }, cost_usd }`.

Streaming events: `{"type":"delta","text":"…"}` repeated, then
`{"type":"done", "usage":…, "cost_usd":…}`. With the SDK:

```js
for await (const text of kito.stream('Explain fractions', { user: 'student_42' })) process.stdout.write(text);
```

## 4. Drop-in widget (no UI work)

On your server, make a one-hour token for the signed-in student:

```js
const { token } = await kito.createSession({ id: 'student_42', name: 'Ada' });
```

In your page:

```html
<script src="https://backend.learnrithm.com/developers/widget.js" data-token="TOKEN" data-color="#4f46e5"></script>
```

Optional attributes: `data-title`, `data-position="left"`. From JavaScript:
`Learnrithm.init({ token })`, `Learnrithm.open()`, `Learnrithm.close()`, `Learnrithm.destroy()` (on sign-out). Listen
for `learnrithm:token-expired` on `window` to fetch a fresh token.

The widget only works on the sites registered for your account. Try it at
`/developers/demo`.

## 5. Your numbers

| | |
|---|---|
| `GET /developers/v1/usage?days=30` | Messages, tokens and cost per day |
| `GET /developers/v1/logs?limit=50&user=ID&before=TIME` | Every request: student, tokens, cost, latency, question and answer |
| `GET /developers/v1/users?sort=recent\|cost\|messages` | Per student: email, name, messages, tokens, cost |
| `GET /developers/v1/users/ID` | One student and their recent requests |
| `GET /developers/v1/balance` | API credits and top-ups |
| `POST /developers/v1/billing/checkout` `{ "amount_usd": 20 }` | Returns a `checkout_url` to pay ($5–$5,000) |
| `GET /developers/v1/me` | Your account and limits |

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
