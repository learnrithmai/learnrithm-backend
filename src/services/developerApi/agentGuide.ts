/**
 * Plain-text integration guide served at /developers/llms.txt, written so an
 * AI coding agent (or a beginner) can integrate from this one page.
 */
export const AGENT_GUIDE = `# Learnrithm AI for Developers

Add an AI tutor ("Kito") to any learning app. Base URL: https://api.learnrithm.com
Full documentation with examples in curl, Node, Python, PHP, Java, Go, C#, C++ and Ruby, every error and its fix: https://developers.learnrithm.com/docs

## Rules
- Call the API from your SERVER only. The API key (starts with lrn_live_) is a secret.
- Never put the API key in browser or mobile app code. Requests that carry a browser Origin header are refused.
- Send "user": a stable id for the student. Usage, cost and limits are tracked per user.

## Quick start (Node 18+)
npm i learnrithm

import Learnrithm from 'learnrithm';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });

## Quick start (any language, HTTP)
POST /v1/chat
Authorization: Bearer lrn_live_...
Content-Type: application/json

{ "message": "What is photosynthesis?", "user": "student_42" }

Response 200:
{ "id": "req_...", "reply": "...", "session_id": null,
  "suggested_topics": ["Chloroplast structure", "Light-dependent reactions"], "weak_topics": [],
  "model": "kito-tutor-1",
  "usage": { "prompt_tokens": 120, "completion_tokens": 180, "total_tokens": 300, "estimated": false },
  "cost_usd": 0.00033 }

## Chat options
- "message": string. One question. OR
- "messages": [{ "role": "user" | "assistant", "content": string }] for a conversation (max 20 messages, 4000 characters each, last one from the user).
- "user": string id, or { "id": string, "email"?: string, "name"?: string }. Required. ("user_id": string also works.)
- "session_id": optional id of yours (letters, digits, . _ : -). The conversation is saved under it, so each later call sends only the new "message".
- "level": optional, the student's level or exam, e.g. "JAMB", "WAEC", "NECO", "POST-UTME", "Grade 8".
- "weak_topics": optional array of topics the student finds hard. Remembered per student; Kito also adds topics the student says they struggle with.
- "context": optional string (max 600 characters) describing what the student is looking at, e.g. "Grade 8 biology, lesson: photosynthesis".
- "stream": true for Server-Sent Events. Each event is a line "data: {json}" followed by a blank line:
    {"type":"delta","text":"..."}   repeated
    {"type":"done","id":"...","session_id":"...","suggested_topics":[...],"weak_topics":[...],"usage":{...},"cost_usd":0.0003}
    {"type":"error","code":"...","message":"..."}
- "max_tokens": optional, 16 to 800 (default 500).

## Drop-in chat widget (no UI work)
1. On your server: POST /v1/widget-tokens with { "user": { "id": "student_42", "name": "Ada" } } -> { "token": "lrn_sess_...", "expires_in": 3600 }
2. In your page: <script src="https://api.learnrithm.com/widget.js" data-token="lrn_sess_..." data-color="#4f46e5"></script>
The token lasts one hour and works for that one student only. Your site's address must be on your account's allowed sites list (dashboard, Widget page).

## Sessions and weak topics
GET /v1/sessions/SESSION_ID        the saved messages of a conversation
DELETE /v1/sessions/SESSION_ID     forget it
GET /v1/weak-topics/USER_ID        topics this student finds hard: [{ "topic", "source": "partner" | "chat", "added_at" }]
DELETE /v1/weak-topics/USER_ID     body { "topic": "..." } removes one; no body clears the list

## Notes to questions, scoring, mastery
POST /v1/documents   multipart: file (PDF, DOCX, TXT, MD, up to 50 MB) + user_id + num_questions (1-30, default 10) + difficulty (easy|medium|hard|mixed) + level + topic
                     or JSON: { "user": "...", "text": "the notes", "num_questions": 10 }
  -> { "document_id", "topic", "extracted_text_preview", "questions": [{ "id", "type": "mcq", "question", "options": [4], "answer", "answer_index", "explanation", "difficulty", "concept" }] }
  Only the extracted text is kept, never the file. POST /v1/upload is the same endpoint.
GET /v1/questions?document_id=ID     the questions again
POST /v1/attempts    { "user": "...", "answers": [{ "question_id": "q_...", "answer": "B" | 1 | "option text" }] }
  -> { "score", "total", "percent", "feedback", "results": [{ "question_id", "correct", "your_answer", "correct_answer", "explanation", "concept" }], "concepts": [...], "weak_concepts": [...], "next_step": {...} }
POST /v1/evidence    results from YOUR OWN tests: { "user": "...", "results": [{ "concept": "Quadratic equations", "correct": true, "difficulty"?: "easy|medium|hard", "choices"?: 4, "at"?: ISO_TIME }] }
GET /v1/users/ID/mastery   per concept: mastery, learned, retention, spaced_days, next_review_at, review_due, status (mastered|learning|struggling); plus summary, next_step, weak_concepts, strengths, review_due
GET /v1/insights     all your students: hardest_concepts, students_needing_help, reviews_due

How mastery works: "learned" allows for lucky guesses and careless slips (one right answer is about 0.55, three in a row about 0.96). "retention" falls over time and falls more slowly after spaced successes. "mastered" needs correct answers on 3 separate days. next_review_at is when retention is predicted to reach 90%.

## Courses (written in the background)
POST /v1/courses     { "user": "...", "topic": "Quadratic equations" | "document_id": "doc_..." | "text": "notes", "level"?: "WAEC", "num_modules"?: 1-8 (default 4), "lessons_per_module"?: 1-5 (default 3) }
  -> 202 { "course_id": "crs_...", "status": "generating", "generation": { "lessons_ready", "lessons_total" }, "progress": {...} }
  One course per student is written at a time (409 course_in_progress). It takes one to three minutes.
GET /v1/courses/ID   poll every 3 to 5 seconds until "status" is "ready" or "failed" (then "error" says why). Lessons appear module by module.
  -> { "course_id", "title", "description", "status", "progress": { "completed_lessons", "total_lessons", "percent", "next_lesson_id" },
       "modules": [{ "id": "m1", "title", "lessons": [{ "id": "m1l1", "title", "concept", "ready", "completed", "content" (markdown), "key_points": [], "check": { "question", "options": [4], "answer", "answer_index", "explanation" } }] }] }
GET /v1/courses?user=ID          that student's courses, newest first
POST /v1/courses/ID/progress     { "lesson_id": "m1l1", "completed"?: true, "answer"?: "B" | 1 | "option text" }  marks the lesson done; with "answer" the check question is scored and counts toward mastery
DELETE /v1/courses/ID

## Flashcards (uses the model; charged)
POST /v1/flashcards   { "user": "...", "topic": "..." | "document_id": "doc_..." | "text": "notes", "num_cards"?: 1-40 (default 12), "level"?: "WAEC" }
  -> 201 { "deck_id": "deck_...", "title", "cards": [{ "id": "fc_...", "front", "back", "concept" }] }
GET /v1/flashcards/due?user=ID&deck_id=&limit=20   the cards to show now, most urgent first; each has "reason": "struggling" | "missed_last_time" | "review_due" | "new"
POST /v1/flashcards/cards/CARD_ID/review   { "rating": "again" | "hard" | "good" | "easy" }  -> { "mastery", "next_review_at" }  (feeds mastery and the streak)
GET /v1/flashcards?user=ID    GET /v1/flashcards/decks/DECK_ID    DELETE /v1/flashcards/decks/DECK_ID

## Snap a question (uses a vision model; charged)
POST /v1/snap   multipart: image (JPEG, PNG or WebP, up to 8 MB) + user_id + note? + level?     or JSON: { "user": "...", "image_base64": "...", "note"?, "level"? }
  -> { "question": "the question as read", "subject", "concept", "steps": ["..."], "answer", "cost_usd" }
  422 unreadable_image when no question can be read. The photo is not stored.

## Exam mode (free; no model call)
POST /v1/exams   { "user": "...", "document_ids": ["doc_..."] (1-10), "duration_minutes": 1-300, "num_questions"?: 1-100, "exam"?: "JAMB", "pass_percent"?: 50, "title"?, "shuffle"?: true }
  -> 201 { "exam_id": "exam_...", "status": "in_progress", "ends_at", "seconds_left", "questions": [{ "number", "id", "question", "options", "difficulty" }] }
  Questions carry NO answers, so this response is safe to pass to the student's screen.
POST /v1/exams/ID/submit   { "answers": [{ "question_id", "answer": "B" | 1 | "option text" }] }  once per exam (409 already_submitted); an empty list is allowed
  -> { "status": "submitted", "result": { "score", "total", "percent", "passed", "unanswered", "timed_out", "time_taken_seconds", "by_concept": [{ "concept", "correct", "total", "percent" }] }, "review": [{ "question", "your_answer", "correct_answer", "correct", "explanation", "concept" }] }
GET /v1/exams/ID     status "in_progress" | "expired" | "submitted"       GET /v1/exams?user=ID

## Study plans (free; no model call)
POST /v1/study-plans   { "user": "...", "exam_date": "2027-05-14", "topics"?: ["..."] (up to 60), "document_id"?: "doc_...", "daily_minutes"?: 15-480 (default 60), "rest_days"?: ["sunday"], "timezone"?: "Africa/Lagos", "exam"?: "WAEC" }
  -> 201 { "plan_id": "plan_...", "days_until_exam", "days": [{ "date", "weekday", "minutes", "tasks": [{ "id": "d1t1", "type": "learn" | "practise" | "review" | "revise" | "mock_exam", "topic", "minutes", "reason", "completed" }] }], "unscheduled_topics": [], "progress": {...} }
  With no topics, the student's own tracked concepts are used. Weak topics come first; each topic returns after 1, 3, 7 and 14 study days; the last days are revision and a mock exam.
GET /v1/study-plans/ID/today   -> { "tasks": [...], "catch_up": [...], "rest_day", "days_until_exam" }
POST /v1/study-plans/ID/tasks/TASK_ID   { "completed"?: true }      GET /v1/study-plans/ID      GET /v1/study-plans?user=ID      DELETE /v1/study-plans/ID

## Streaks
GET /v1/users/ID/streak                -> { "current", "longest", "active_today", "at_risk", "last_active_day", "active_days", "timezone" }
POST /v1/users/ID/streak/check-in      body { "timezone"?: "Africa/Lagos" }  counts today for learning done outside Learnrithm, and sets the student's time zone
A streak grows by itself when the student chats with Kito, answers questions or checks, or you report results. "at_risk": active yesterday, not yet today.

## Assignments
POST /v1/assignments   { "title": "...", "document_id": "doc_...", "user_ids": ["a", "b"] (1-500), "due_at"?: ISO_TIME, "instructions"?: "...", "num_questions"?: 1-30 }
  -> 201 { "assignment_id": "asg_...", "questions": [...], "students": [{ "user_id", "status": "assigned" | "overdue" | "submitted" | "submitted_late", "score", "percent", "submitted_at" }], "submitted", "average_percent", "due_at", "past_due" }
  The questions are those of the document (create them first with POST /v1/documents).
GET /v1/assignments/ID                 the same, with every student's status
GET /v1/assignments?user=ID            one student's assignments, each with "student": { "status", "score", "percent" }
POST /v1/assignments/ID/submissions    { "user": "a", "answers": [{ "question_id", "answer" }] }  once per student (409 already_submitted); unanswered questions count as wrong; feeds mastery
DELETE /v1/assignments/ID

## Notifications (you send them; we work out what to say)
GET /v1/users/ID/notifications   -> { "notifications": [{ "id", "type", "priority": "high" | "normal" | "low", "title", "body", "data" }] }
  types: assignment_overdue, assignment_due (within 48 h), streak_at_risk, review_due, struggling, course_ready, course_continue
GET /v1/notifications?limit=50   the same for your most recently active students, in one call (for a daily job)
"id" stays the same while the reason stays the same, so store the ids you have sent and skip repeats. Learnrithm never contacts your students itself.

## Webhooks (optional; saves polling)
Set one https address in the dashboard (Webhooks page). Learnrithm POSTs JSON events to it:
  { "id": "evt_...", "type": "course.ready" | "course.failed" | "assignment.submitted" | "exam.submitted" | "streak.milestone" | "credits.added" | "credits.low" | "credits.exhausted" | "ping", "created_at": ISO_TIME, "data": {...} }
Headers: webhook-id, webhook-timestamp (unix seconds), webhook-signature: "v1," + base64(HMAC_SHA256(key, id + "." + timestamp + "." + raw_body)), where key = base64-decode of the signing secret without its "whsec_" prefix.
Verify the signature on the RAW body and reject timestamps older than 5 minutes. Answer 2xx within 5 seconds. Failed deliveries are retried after 5 s and 30 s with the same webhook-id, so make handling idempotent. Everything in an event can also be read from the API.

## Your data
GET /v1/usage?days=30       messages, tokens and cost per day
GET /v1/logs?limit=50&user=ID&before=ISO_TIME   every request, newest first
GET /v1/users?sort=recent|cost|messages          per student: email, name, messages, tokens, cost
GET /v1/users/ID            one student with recent requests
GET /v1/balance             API credits and top-ups
POST /v1/billing/checkout   { "amount_usd": 20 } -> { "checkout_url": "..." } (open it to pay)
GET /v1/me                  your account settings and limits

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
