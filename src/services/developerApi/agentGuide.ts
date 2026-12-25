/**
 * Plain-text integration guide served at /developers/llms.txt, written so an
 * AI coding agent (or a beginner) can integrate from this one page.
 */
export const AGENT_GUIDE = `# Learnrithm AI for Developers

Add an AI tutor ("Kito") to any learning app. Base URL: https://backend.learnrithm.com

## Rules
- Call the API from your SERVER only. The API key (starts with lrn_live_) is a secret.
- Never put the API key in browser or mobile app code. Requests that carry a browser Origin header are refused.
- Send "user": a stable id for the student. Usage, cost and limits are tracked per user.

## Quick start (Node 18+)
npm i learnrithmai

import Learnrithm from 'learnrithmai';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });

## Quick start (any language, HTTP)
POST /developers/v1/chat
Authorization: Bearer lrn_live_...
Content-Type: application/json

{ "message": "What is photosynthesis?", "user": "student_42" }

Response 200:
{ "id": "req_...", "reply": "...", "model": "kito-tutor-1",
  "usage": { "prompt_tokens": 120, "completion_tokens": 180, "total_tokens": 300, "estimated": false },
  "cost_usd": 0.00033 }

## Chat options
- "message": string. One question. OR
- "messages": [{ "role": "user" | "assistant", "content": string }] for a conversation (max 20 messages, 4000 characters each, last one from the user).
- "user": string id, or { "id": string, "email"?: string, "name"?: string }. Required.
- "context": optional string (max 600 characters) describing what the student is looking at, e.g. "Grade 8 biology, lesson: photosynthesis".
- "stream": true for Server-Sent Events. Each event is a line "data: {json}" followed by a blank line:
    {"type":"delta","text":"..."}   repeated
    {"type":"done","id":"...","usage":{...},"cost_usd":0.0003}
    {"type":"error","code":"...","message":"..."}
- "max_tokens": optional, 16 to 800 (default 500).

## Drop-in chat widget (no UI work)
1. On your server: POST /developers/v1/sessions with { "user": { "id": "student_42", "name": "Ada" } } -> { "token": "lrn_sess_...", "expires_in": 3600 }
2. In your page: <script src="https://backend.learnrithm.com/developers/widget.js" data-token="lrn_sess_..." data-color="#4f46e5"></script>
The token lasts one hour and works for that one student only. Your site's address must be on your account's allowed list (ask Learnrithm to add it).

## Your data
GET /developers/v1/usage?days=30       messages, tokens and cost per day
GET /developers/v1/logs?limit=50&user=ID&before=ISO_TIME   every request, newest first
GET /developers/v1/users?sort=recent|cost|messages          per student: email, name, messages, tokens, cost
GET /developers/v1/users/ID            one student with recent requests
GET /developers/v1/balance             API credits and top-ups
POST /developers/v1/billing/checkout   { "amount_usd": 20 } -> { "checkout_url": "..." } (open it to pay)
GET /developers/v1/me                  your account settings and limits

## Errors
Every error is JSON: { "error": { "code": "...", "message": "..." } }
400 invalid_request | user_required | conversation_too_long
401 invalid_api_key | api_key_expired | api_key_revoked
402 insufficient_credits            add credits
403 secret_key_in_browser | account_disabled | ip_not_allowed
429 rate_limited | end_user_daily_limit | daily_limit | too_many_concurrent_requests   (see Retry-After when present)
502 upstream_error                  retry once after a short wait
503 service_daily_limit | service_unavailable
`;
