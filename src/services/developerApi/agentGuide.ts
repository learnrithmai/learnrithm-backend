/**
 * The page served at /developers/llms.txt (https://api.learnrithm.com/llms.txt).
 *
 * It is a working brief for an AI coding assistant that has been asked to put
 * Learnrithm AI into someone's product, and it is also readable by a person.
 * It is written as instructions, in this order on purpose: first study the
 * project, then decide where each feature belongs, then plan, build and check,
 * with the full API reference last. An assistant that jumps straight to the
 * reference bolts a chat box onto a page; the order is what gets the features
 * placed where the product needs them.
 *
 * Keep the reference in step with the routes (src/routes/developers/index.ts)
 * and with docs.html in the dashboard repo. A test checks that every /v1 route
 * is mentioned here.
 */
export const AGENT_GUIDE = `# Learnrithm AI for Developers: integration brief for AI coding assistants

You are helping a developer add Learnrithm AI to their own learning product. Learnrithm gives an app a tutor ("Kito") and a learning engine: chat, questions from notes, marking, mastery tracking, courses, flashcards, photo-of-a-question solving, timed exams, study plans, streaks, assignments, notifications and explanation videos. Base URL: https://api.learnrithm.com

Human documentation with examples in nine languages, every error and its fix: https://developers.learnrithm.com/docs

Follow the five steps below in order. Do not write integration code before step 3 is agreed.

## Step 1. Study the project before you touch it

Read the codebase until you can answer every question below from what you saw, not from what is usual. Open the files; do not guess from folder names.

1. What does the product do, and for whom? (school app, exam prep, tutoring marketplace, LMS, corporate training, kids' app…) Which exams, levels or subjects?
2. Stack: language, framework, where server code runs (routes, controllers, server actions, serverless functions), where the UI lives, how the app is built and deployed, how tests are run.
3. Secrets: where environment variables are defined and read; how existing third-party keys are kept away from the client.
4. Users: the user model, the stable id of a student, roles (student, teacher, parent, admin), how a request is authenticated on the server, the student's time zone, level or exam if stored.
5. Learning content the app already has: courses, lessons, notes, uploaded files, past questions, quizzes, homework. Where each is stored and how it is shown.
6. Assessment today: how questions are answered and scored, where results are saved.
7. Engagement today: progress screens, streaks, reminders, push or email, any scheduled jobs.
8. Any AI already in the app (another provider, a chatbot): what it does and what it costs to keep.
9. Conventions: HTTP client, error handling, logging, validation, folder layout, naming, design system. You will copy these, not introduce your own.
10. Constraints: mobile app (keys cannot live in it), no backend yet, a CSP that blocks iframes, offline use, child-safety or data-protection rules.

Then write a short "What I found" summary for the developer (ten lines or fewer) and list anything you could not determine. Ask at most three questions, only about things the code cannot tell you (for example: which exam boards, who pays for usage, whether teachers exist).

## Step 2. Decide where each feature belongs

Go through EVERY row. For each feature say "use it here: <screen or flow, file path>" or "leave it out because <reason>". Leaving a feature out is fine when the product has no place for it; ignoring a feature without saying so is not.

| The product has… | Use | Put it… |
|---|---|---|
| Any lesson, topic or question screen | Chat (streamed, with session_id, level, context) | as "Ask Kito" beside the content, with context set to what is on screen |
| Notes, PDFs, textbooks, teacher uploads | Documents to questions | as "Practise this" on the note or file; keep the document_id with the note |
| Its own quizzes or tests | Evidence | in the code that saves a result, so mastery knows about it |
| A quiz it wants us to mark | Attempts | where answers are submitted; show explanation and video on wrong answers |
| A progress or profile screen | Mastery, next_step | as "what you know" and "do this next" |
| A teacher or admin area | Insights, assignments, usage | as class weak spots, set homework, cost per student |
| A course catalogue, or gaps in it | Courses | as "build me a course on…" or to fill a missing topic |
| Revision features | Flashcards (due list) | as a daily review screen |
| A camera, or homework help | Snap | as "photo of a question" |
| Exam preparation | Exam mode, study plans | as timed mocks and a plan up to the exam date |
| Daily habits, reminders, push | Streaks, notifications | read our computed notifications and send them through the app's own push or email |
| Long tasks or billing alerts | Webhooks | on the server, instead of polling |
| No time to build UI | Widget | one script tag |

Give the developer this table filled in, plus a build order. Recommend starting with one thin slice that works end to end (usually chat on one screen), then evidence or attempts so mastery starts filling, then the rest.

## Step 3. Plan, then get a yes

State: files you will add or change, the server routes you will create, the environment variable (LEARNRITHM_API_KEY), what is stored in the app's own database (see "What to store"), what each slice costs in credits, and how each will be tested. Wait for the developer to agree before building.

## Step 4. Build it properly

Non-negotiable:
- The API key (lrn_live_…) is a secret. Call Learnrithm from the SERVER only. Never put the key in browser, mobile or desktop client code, in a public env variable (NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_), in the repository, or in logs. A request carrying a browser Origin header is refused (403 secret_key_in_browser).
- The client talks to the developer's own server; that server checks who the signed-in user is and calls Learnrithm with THAT user's id. Never take the student id from the client unchecked: one student could read or spend as another.
- A mobile or no-backend app needs one small server or serverless function for this. Say so; do not work around it.
- Teacher and cost data (insights, usage, logs, users, balance) go behind the app's staff check.
- Never send answers to the screen before the student has answered: strip "answer", "answer_index" and "explanation" from questions and lesson checks on the server. Exam papers already come without them.

Do it well:
- Reuse the project's own HTTP client, error type, logger, validation and UI components. Match its style.
- Put all Learnrithm calls in one server module (a small client wrapper) so the key and base URL live in one place. In Node, use the package: npm i learnrithm.
- Students are never signed in to Learnrithm and never need an account with it. Whoever the app has signed in (email and password, Google, Apple, a school login, anything) is passed as "user": take the app's own stable user id from the verified session on the server (the database id, or the provider's "sub"; never an email that can change, never an id sent by the client) and send { "id", "name", "email" } the first time. The same id on every call is how Learnrithm recognises the student: their chat memory, mastery, streak and usage all hang on it. A new id is simply a new student; nothing has to be created first. Send "level" (exam or grade) whenever the app knows it: answers and questions are pitched to it.
- Chat: stream it; pass session_id so Kito remembers (one id per conversation, e.g. "<userId>:<lessonId>"); pass context describing what is on screen; render markdown; show suggested_topics as tappable follow-ups.
- Handle every error by its code, not by its text. At minimum: 402 insufficient_credits (tell staff, show the student a calm "try later"), 429 (wait for Retry-After, then retry once), 502 upstream_error (retry once), 404 *_not_found, 409 already_submitted and course_in_progress. Log error.request_id.
- Courses are written in the background: return at once, then poll GET /v1/courses/ID every 3 to 5 seconds or use the course.ready webhook. Show lessons as they arrive.
- "video" can be null on anything that carries it. Show the explanation text always, the video when present. Load the player only when the student presses play.
- Loading, empty and error states for every new screen. Nothing may hang or show raw JSON.
- Do not call a charged endpoint on page load or in a loop. Generate once, store the id, read it back.
- Write tests the way the project does, with Learnrithm calls mocked.

What to store in the app's own database:
- document_id against the note or file it came from; course_id, deck_id, plan_id, exam_id, assignment_id against the student or class; session_id per conversation; ids of notifications already sent.
- Not needed: mastery, streaks, logs. Read them from the API when shown.

## Step 5. Check, then hand over

Prove each slice with a real call using the developer's key from the server environment (never print the key). Then confirm:
- Searching the client bundle and the repository for "lrn_live_" finds nothing.
- A signed-out request to each new server route is refused; student A cannot read student B's data.
- With the key removed or credits at zero the screens fail politely.
- The dashboard at https://developers.learnrithm.com shows the calls under Logs and no surprises under Errors (or GET /v1/errors).
Finish with a summary: what was added and where, what each action costs, what was left out and why, and what the developer must do themselves (add credits, set the webhook address, add allowed sites for the widget).

# Reference

Auth on every request: "Authorization: Bearer lrn_live_…". JSON in and out unless marked multipart. Every error: { "error": { "code", "message", "request_id" } }; the id is also in the X-Request-Id header.
Charged calls (they use the tutor): chat, documents, courses, flashcards, snap. Everything else is free. Every charged response carries "usage" and "cost_usd": log it, and quote real figures to the developer rather than guessing. As a guide only (prices are per token and can change): a chat reply or a snap is a small fraction of a cent, a set of questions or flashcards about a tenth of a cent, a four-module course under one cent.

## Node package
npm i learnrithm
import Learnrithm from 'learnrithm';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42', level: 'WAEC', session: 'student_42:lesson_7' });
for await (const text of kito.stream('Explain it again', { user: 'student_42', session: 'student_42:lesson_7' })) write(text);
Methods mirror the endpoints below (also webhook, setWebhook, rotateWebhookSecret, testWebhook, removeWebhook): createQuestions, submitAnswers, recordResults, mastery, insights, createCourse, course, completeLesson, createFlashcards, dueFlashcards, reviewFlashcard, snap, startExam, submitExam, createStudyPlan, studyPlanToday, completeStudyTask, streak, checkInStreak, createAssignment, submitAssignment, notifications, usage, logs, errors, users, balance, createWidgetToken. A failed call throws LearnrithmError with .code, .status and .requestId.

## Chat
POST /v1/chat
{ "message": "What is photosynthesis?", "user": "student_42" }
-> { "id", "reply", "session_id", "suggested_topics": [..], "weak_topics": [..], "model", "usage": { "prompt_tokens", "completion_tokens", "total_tokens" }, "cost_usd" }
- "message": one question, or "messages": [{ "role": "user" | "assistant", "content" }] (max 20, 4000 characters each, last from the user).
- "user": string id, or { "id", "email"?, "name"? }. Required.
- "session_id": an id of yours (letters, digits, . _ : -). The conversation is saved under it; later calls send only the new message.
- "level": "JAMB", "WAEC", "IGCSE", "Grade 8"… "context": what the student is looking at (max 600 characters). "weak_topics": [..] topics you know they find hard (remembered; Kito adds to them). "max_tokens": 16 to 800 (default 500).
- "stream": true for Server-Sent Events, each "data: {json}" then a blank line: {"type":"delta","text"} repeated, then {"type":"done", …same fields as above} or {"type":"error","code","message","request_id"}.
- suggested_topics is usually present but can be empty: handle both.
GET /v1/sessions/ID (saved messages)   DELETE /v1/sessions/ID
GET /v1/weak-topics/USER_ID -> [{ "topic", "source", "added_at" }]   DELETE /v1/weak-topics/USER_ID  body { "topic" } removes one; no body clears all

## Notes to questions, marking, mastery
POST /v1/documents   multipart: file (PDF, DOCX, TXT, MD, up to 50 MB; text is extracted, the file is not kept) + user_id + num_questions (1-30, default 10) + difficulty (easy|medium|hard|mixed) + level + topic
                     or JSON { "user", "text": "the notes", "num_questions": 10 }
-> { "document_id", "topic", "truncated", "questions": [{ "id", "question", "options": [4], "answer", "answer_index", "explanation", "difficulty", "concept", "video" }] }
GET /v1/questions?document_id=ID   GET /v1/documents/ID (the document and its extracted text)   DELETE /v1/documents/ID (the document and its questions)
POST /v1/attempts   { "user", "answers": [{ "question_id", "answer": "B" | 1 | "option text" }] }
-> { "score", "total", "percent", "feedback", "results": [{ "question_id", "correct", "your_answer", "correct_answer", "explanation", "concept", "video" }], "concepts": [..], "weak_concepts": [..], "next_step": { "concept", "action", "difficulty", "reason" } }
POST /v1/evidence   results from the app's OWN tests: { "user", "results": [{ "concept": "Quadratic equations", "correct": true, "subject"?, "difficulty"?, "choices"?: 4, "at"?: ISO_TIME }] }
GET /v1/users/ID/mastery -> { "summary", "next_step", "weak_concepts", "strengths", "review_due", "concepts": [{ "concept", "mastery", "learned", "retention", "attempts", "accuracy_percent", "next_review_at", "review_due", "trend", "status": "mastered" | "learning" | "struggling" }] }
GET /v1/insights -> every student on the account: "hardest_concepts", "strongest_concepts", "students_needing_help", "reviews_due". It is account-wide: if the app has classes or schools, filter the students to the viewer's own on the server, or build a class view from each student's mastery.
Mastery allows for lucky guesses and slips, fades with time, and needs correct answers on three separate days to count as mastered.

## Explanation videos
Questions, marked answers, exam reviews, course lessons and snap answers carry "video": { "id", "title", "channel", "url", "embed_url", "thumbnail" } or null. A new idea's video is found a few seconds after the questions are created, so it is often null at creation and present when answers are marked. Free. Send "videos": false on documents or snap to leave them out.

## Courses (written in the background)
POST /v1/courses   { "user", "topic": "…" | "document_id" | "text", "level"?, "num_modules"?: 1-8 (4), "lessons_per_module"?: 1-5 (3) } -> 202 { "course_id", "status": "generating", "generation": { "lessons_ready", "lessons_total" } }
GET /v1/courses/ID -> { "title", "description", "status": "generating" | "ready" | "failed", "error", "progress": { "completed_lessons", "total_lessons", "percent", "next_lesson_id" }, "modules": [{ "id", "title", "lessons": [{ "id", "title", "concept", "ready", "completed", "content" (markdown), "key_points": [], "video", "check": { "question", "options": [4], "answer", "answer_index", "explanation" } }] }] }
POST /v1/courses/ID/progress   { "lesson_id", "completed"?: true, "answer"?: "B" | 1 | "text" }  with "answer" the check is marked and counts toward mastery
GET /v1/courses?user=ID   DELETE /v1/courses/ID      One course per student is written at a time (409 course_in_progress); it takes one to three minutes.

## Flashcards
POST /v1/flashcards   { "user", "topic" | "document_id" | "text", "num_cards"?: 1-40 (12), "level"? } -> { "deck_id", "title", "cards": [{ "id", "front", "back", "concept" }] }
GET /v1/flashcards/due?user=ID&deck_id=&limit=20   cards to show now, most urgent first, each with "reason"
POST /v1/flashcards/cards/CARD_ID/review   { "rating": "again" | "hard" | "good" | "easy" } -> { "mastery", "next_review_at" }
GET /v1/flashcards?user=ID   GET /v1/flashcards/decks/ID   DELETE /v1/flashcards/decks/ID

## Snap a question
POST /v1/snap   multipart: image (JPEG, PNG, WebP, up to 8 MB) + user_id + note? + level?   or JSON { "user", "image_base64", "note"?, "level"? }
-> { "question", "subject", "concept", "steps": [..], "answer", "video", "cost_usd" }     422 unreadable_image. The photo is not kept.

## Exam mode (free)
POST /v1/exams   { "user", "document_ids": [1-10], "duration_minutes": 1-300, "num_questions"?, "exam"?, "pass_percent"?, "title"?, "shuffle"? } -> { "exam_id", "ends_at", "seconds_left", "questions": [{ "number", "id", "question", "options", "difficulty" }] }  (no answers: safe to show)
POST /v1/exams/ID/submit   { "answers": [..] }  once (409 already_submitted) -> { "result": { "score", "total", "percent", "passed", "unanswered", "timed_out", "time_taken_seconds", "by_concept": [..] }, "review": [{ "question", "your_answer", "correct_answer", "correct", "explanation", "concept", "video" }] }
GET /v1/exams/ID   GET /v1/exams?user=ID

## Study plans (free)
POST /v1/study-plans   { "user", "exam_date": "2027-05-14", "topics"?: [..], "document_id"?, "daily_minutes"?: 15-480 (60), "rest_days"?: ["sunday"], "timezone"?: "Africa/Lagos", "exam"? } -> { "plan_id", "days_until_exam", "days": [{ "date", "tasks": [{ "id", "type": "learn" | "practise" | "review" | "revise" | "mock_exam", "topic", "minutes", "reason", "completed" }] }] }
GET /v1/study-plans/ID/today -> { "tasks", "catch_up", "rest_day", "progress" }   POST /v1/study-plans/ID/tasks/TASK_ID { "completed"?: true }   GET /v1/study-plans/ID   GET /v1/study-plans?user=ID   DELETE /v1/study-plans/ID

## Streaks, assignments, notifications (free)
GET /v1/users/ID/streak -> { "current", "longest", "active_today", "at_risk", "timezone" }   POST /v1/users/ID/streak/check-in { "timezone"? }  (streaks also grow by themselves from chat, answers and evidence)
POST /v1/assignments   { "title", "document_id", "user_ids": [1-500], "due_at"?, "instructions"?, "num_questions"? } -> { "assignment_id", "questions", "students": [{ "user_id", "status", "score", "percent" }] }
GET /v1/assignments/ID   GET /v1/assignments?user=ID   POST /v1/assignments/ID/submissions { "user", "answers" } once per student   DELETE /v1/assignments/ID
GET /v1/users/ID/notifications -> [{ "id", "type": assignment_overdue | assignment_due | streak_at_risk | review_due | struggling | course_ready | course_continue, "priority", "title", "body", "data" }]   GET /v1/notifications?limit=50 for all recent students in one call
Learnrithm never contacts students. The app sends these through its own channel; "id" is stable while the reason holds, so store sent ids and skip repeats.

## Webhooks (optional; saves polling)
Learnrithm POSTs events to one https address on the developer's server. Set it up from code with the API key (or on the dashboard's Webhooks page):
1. Add a route on the server that accepts POST with the RAW body (no JSON parsing before the signature check).
2. Register it and choose the events:
   POST /v1/webhook   { "url": "https://app.example.com/learnrithm/webhook", "events": ["course.ready", "course.failed", "credits.low"] }   ("events": "*" for all; leave it out to keep the current choice)
   -> { "url", "secret": "whsec_…" (only the first time: store it as LEARNRITHM_WEBHOOK_SECRET in the server environment, never in code), "subscribed_events": [..] }
3. POST /v1/webhook/test sends a "ping" event and reports { "delivered", "http_status", "error" }: use it to prove the route works.
GET /v1/webhook -> { "url", "has_secret", "subscribed_events", "events": [{ "type", "description", "subscribed" }], "deliveries": [recent attempts] }
POST /v1/webhook { "events": [..] } changes the subscription only.   POST /v1/webhook/rotate -> a new secret (the old one stops working at once).   DELETE /v1/webhook
Subscribe only to what the product acts on: course.ready and course.failed if it builds courses; assignment.submitted and exam.submitted for a teacher view; streak.milestone for rewards; credits.low and credits.exhausted to alert staff; credits.added to confirm payments. Register once (a setup script or deploy step), not on every server start. The account owner is emailed when a key changes the address.
Events: course.ready, course.failed, assignment.submitted, exam.submitted, streak.milestone, credits.added, credits.low, credits.exhausted, ping (the test event, always sent). Body { "id", "type", "created_at", "data" }.
Verify on the RAW body: webhook-signature = "v1," + base64(HMAC_SHA256(key, webhook-id + "." + webhook-timestamp + "." + body)), key = base64-decode of the secret without "whsec_". Reject timestamps older than 5 minutes. Answer 2xx within 5 seconds; retries reuse the same webhook-id, so handle each id once.

## Widget (no UI work)
Server: POST /v1/widget-tokens { "user": { "id", "name"? } } -> { "token": "lrn_sess_…", "expires_in": 3600 }
Page: <script src="https://api.learnrithm.com/widget.js" data-token="lrn_sess_…" data-color="#0f67f1"></script>   The site must be on the account's allowed sites list.

## Account
GET /v1/me   GET /v1/usage?days=30   GET /v1/logs?limit=50&user=ID&before=ISO   GET /v1/users?sort=recent|cost|messages   GET /v1/users/ID
GET /v1/errors?days=7&limit=50&code=   requests the API refused: { "errors": [{ "id", "at", "method", "path", "status", "code", "message", "user_id" }], "by_code": [..] }
GET /v1/balance -> { "balance_usd", "topup": { "currency", "min", "max" }, "transactions": [{ "id", "type", "amount_usd", "receipt" }] }
POST /v1/billing/checkout   { "amount": 2000 } in the account's own currency (or { "amount_usd": 20 }) -> { "checkout_url" } to open in a browser
GET /v1/billing/receipts/TRANSACTION_ID   the PDF receipt of a payment

## Errors
400 invalid_request | user_required | conversation_too_long | invalid_file | invalid_image | invalid_amount | unsupported_currency
401 invalid_api_key | api_key_expired | api_key_revoked
402 insufficient_credits
403 secret_key_in_browser | origin_not_allowed | ip_not_allowed | account_disabled | not_assigned
404 not_found | document_not_found | question_not_found | course_not_found | lesson_not_found | deck_not_found | card_not_found | exam_not_found | plan_not_found | task_not_found | assignment_not_found | session_not_found
409 already_submitted | course_in_progress
413 file_too_large      422 unreadable_image
429 rate_limited | too_many_concurrent_requests | end_user_daily_limit | daily_limit | busy   (wait for Retry-After)
502 upstream_error (retry once)      503 service_unavailable | service_daily_limit
`;
