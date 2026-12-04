/**
 * The Learnrithm MCP App: one self-contained HTML document that renders the
 * result of a Learnrithm tool inside the chat (spec: "Course and quiz
 * components in the chat").
 *
 * Views, picked from the result's _meta["learnrithm/view"] (falling back to
 * the data's shape):
 *   courses  — list_my_courses, search_learnrithm_content
 *   lesson   — get_topic_lesson (Mark complete → complete_topic)
 *   quiz     — get_practice_questions (Save → submit_quiz_answers)
 *   progress — get_progress
 *   streak   — check_in_streak
 *   newcourse — start_new_course (hand-off to the web course builder)
 *   coursebuild — create_course / get_course_status (live build progress,
 *                 polled from the card, then the saved course's modules and
 *                 lessons with "Start the first lesson")
 * Every view has a "View on Learnrithm" button (host openLink; the URLs
 * already carry utm_source per chatbot).
 *
 * The view script is plain ES2019 kept as a string (no build step): text is
 * only ever set through textContent, never innerHTML, so lesson and quiz text
 * written by learners can't inject markup.
 */
import { APPS_RUNTIME_GLOBAL, appsRuntimeScript, inlineSafe } from "./runtime";

export const CARD_CSS = String.raw`
:root {
  --lr-accent: #2563eb;
  --lr-accent-hover: #1d4ed8;
  --lr-on-accent: #ffffff;
  --lr-bg: var(--color-background-primary, #ffffff);
  --lr-surface: var(--color-background-secondary, #f8fafc);
  --lr-text: var(--color-text-primary, #0f172a);
  --lr-muted: var(--color-text-secondary, #64748b);
  --lr-border: var(--color-border-primary, #e2e8f0);
  --lr-good: var(--color-text-success, #15803d);
  --lr-good-bg: var(--color-background-success, #dcfce7);
  --lr-bad: var(--color-text-danger, #b91c1c);
  --lr-bad-bg: var(--color-background-danger, #fee2e2);
  --lr-radius: var(--border-radius-lg, 12px);
  --lr-radius-sm: var(--border-radius-md, 8px);
  --lr-font: var(--font-sans, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  color-scheme: light dark;
}
:root[data-theme="dark"] {
  --lr-accent: #3b82f6;
  --lr-accent-hover: #60a5fa;
  --lr-bg: var(--color-background-primary, #0f172a);
  --lr-surface: var(--color-background-secondary, #1e293b);
  --lr-text: var(--color-text-primary, #f1f5f9);
  --lr-muted: var(--color-text-secondary, #94a3b8);
  --lr-border: var(--color-border-primary, #334155);
  --lr-good: var(--color-text-success, #4ade80);
  --lr-good-bg: var(--color-background-success, #14532d);
  --lr-bad: var(--color-text-danger, #f87171);
  --lr-bad-bg: var(--color-background-danger, #450a0a);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --lr-accent: #3b82f6;
    --lr-accent-hover: #60a5fa;
    --lr-bg: var(--color-background-primary, #0f172a);
    --lr-surface: var(--color-background-secondary, #1e293b);
    --lr-text: var(--color-text-primary, #f1f5f9);
    --lr-muted: var(--color-text-secondary, #94a3b8);
    --lr-border: var(--color-border-primary, #334155);
    --lr-good: var(--color-text-success, #4ade80);
    --lr-good-bg: var(--color-background-success, #14532d);
    --lr-bad: var(--color-text-danger, #f87171);
    --lr-bad-bg: var(--color-background-danger, #450a0a);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { background: var(--lr-bg); color: var(--lr-text); font: 14px/1.5 var(--lr-font); -webkit-font-smoothing: antialiased; }
main { padding: 16px; }
h2 { font-size: 17px; line-height: 1.3; margin: 0; }
h3 { font-size: 15px; line-height: 1.35; margin: 0; }
p { margin: 0; }
.stack { display: flex; flex-direction: column; gap: 12px; }
.center { align-items: center; text-align: center; }
.head { display: flex; flex-direction: column; gap: 2px; }
.kicker { color: var(--lr-accent); font-size: 12px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; }
.muted { color: var(--lr-muted); }
.small { font-size: 12.5px; }
.section { display: flex; flex-direction: column; gap: 8px; }
.section + .section { margin-top: 16px; }
.section-title { color: var(--lr-muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .02em; }
.grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
.card { display: flex; flex-direction: column; gap: 8px; padding: 14px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius); background: var(--lr-surface); }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.chip { display: inline-block; padding: 2px 8px; border: 1px solid var(--lr-border); border-radius: 999px; color: var(--lr-muted); font-size: 12px; white-space: nowrap; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius-sm); }
.row-main { min-width: 0; }
.row-main h3 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar { height: 6px; border-radius: 999px; background: var(--lr-border); overflow: hidden; }
.bar-fill { height: 100%; border-radius: inherit; background: var(--lr-accent); transition: width .3s ease; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; }
.actions.center { justify-content: center; }
.btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; min-height: 36px; padding: 0 14px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius-sm); background: var(--lr-bg); color: var(--lr-text); font: inherit; font-weight: 500; cursor: pointer; }
.btn:hover:not(:disabled) { border-color: var(--lr-accent); }
.btn-primary { background: var(--lr-accent); border-color: transparent; color: var(--lr-on-accent); }
.btn-primary:hover:not(:disabled) { background: var(--lr-accent-hover); }
.btn:disabled { opacity: .55; cursor: default; }
.link { appearance: none; align-self: flex-start; padding: 0; border: 0; background: none; color: var(--lr-accent); font: inherit; font-weight: 500; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
button:focus-visible { outline: 2px solid var(--lr-accent); outline-offset: 2px; }
.notice { padding: 12px 14px; border-radius: var(--lr-radius-sm); background: var(--lr-surface); }
.notice.danger { background: var(--lr-bad-bg); color: var(--lr-bad); }
.loading { display: flex; flex-direction: column; gap: 10px; }
.skeleton { height: 12px; border-radius: 6px; background: var(--lr-border); animation: pulse 1.2s ease-in-out infinite; }
.skeleton.wide { width: 70%; height: 16px; }
@keyframes pulse { 50% { opacity: .5; } }
.lesson-body { display: flex; flex-direction: column; gap: 10px; }
.lesson-body.collapsed { max-height: 180px; overflow: hidden; -webkit-mask-image: linear-gradient(#000 60%, transparent); mask-image: linear-gradient(#000 60%, transparent); }
.question { font-size: 15px; font-weight: 600; }
.options { display: flex; flex-direction: column; gap: 8px; }
.option { appearance: none; display: flex; align-items: flex-start; gap: 10px; width: 100%; min-height: 44px; padding: 10px 12px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius-sm); background: var(--lr-bg); color: var(--lr-text); font: inherit; text-align: left; cursor: pointer; }
.option:hover:not(:disabled) { border-color: var(--lr-accent); }
.option:disabled { cursor: default; }
.option-key { flex: 0 0 auto; width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--lr-border); font-size: 12px; font-weight: 600; line-height: 20px; text-align: center; color: var(--lr-muted); }
.option.correct { border-color: var(--lr-good); background: var(--lr-good-bg); }
.option.correct .option-key { border-color: var(--lr-good); color: var(--lr-good); }
.option.wrong { border-color: var(--lr-bad); background: var(--lr-bad-bg); }
.option.wrong .option-key { border-color: var(--lr-bad); color: var(--lr-bad); }
.feedback { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border-radius: var(--lr-radius-sm); }
.feedback.good { background: var(--lr-good-bg); color: var(--lr-good); }
.feedback.bad { background: var(--lr-bad-bg); color: var(--lr-bad); }
.feedback p { color: var(--lr-text); }
.score { font-size: 15px; }
.score strong { font-size: 28px; }
.tiles { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); }
.tile { padding: 12px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius-sm); background: var(--lr-surface); }
.tile-value { font-size: 22px; font-weight: 700; line-height: 1.2; font-variant-numeric: tabular-nums; }
.days { display: grid; grid-template-columns: repeat(14, minmax(0, 18px)); gap: 4px; }
.day { aspect-ratio: 1; border-radius: 4px; background: var(--lr-border); }
.day.on { background: var(--lr-accent); }
.modules { display: flex; flex-direction: column; gap: 8px; }
.module { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border: 1px solid var(--lr-border); border-radius: var(--lr-radius-sm); }
.lessons { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.lessons li { display: flex; align-items: baseline; gap: 8px; }
.lesson-n { min-width: 2.4em; color: var(--lr-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.big { font-size: 48px; font-weight: 800; line-height: 1; color: var(--lr-accent); font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: reduce) { .skeleton { animation: none; } .bar-fill { transition: none; } }
`;

export const CARD_SCRIPT = String.raw`
(function () {
  "use strict";
  var M = window.__APPS_GLOBAL__;
  var root = document.getElementById("app");
  var app = new M.App({ name: "Learnrithm", version: "1.0.0" }, {}, { autoResize: true });

  // ── DOM helpers (text only, never innerHTML) ──────────────────────────────
  function append(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { for (var i = 0; i < child.length; i++) append(el, child[i]); return; }
    el.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var key in attrs) {
        var value = attrs[key];
        if (value == null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "text") el.textContent = value;
        else if (key.slice(0, 2) === "on") el.addEventListener(key.slice(2), value);
        else el.setAttribute(key, value === true ? "" : String(value));
      }
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function render(node) { while (root.firstChild) root.removeChild(root.firstChild); append(root, node); }
  function same(a, b) { return String(a == null ? "" : a).trim().toLowerCase() === String(b == null ? "" : b).trim().toLowerCase(); }
  function textOf(result) { return result && result.content && result.content[0] && result.content[0].text || ""; }

  // ── Host bridge ───────────────────────────────────────────────────────────
  function openLink(url) {
    if (!url) return;
    app.openLink({ url: url }).catch(function () { window.open(url, "_blank", "noopener"); });
  }
  function ask(text) { app.sendMessage({ role: "user", content: [{ type: "text", text: text }] }).catch(function () {}); }
  function tellModel(text) {
    if (typeof app.updateModelContext !== "function") return;
    app.updateModelContext({ content: [{ type: "text", text: text }] }).catch(function () {});
  }
  function callTool(name, args) {
    return app.callServerTool({ name: name, arguments: args }).then(function (result) {
      if (!result || result.isError) throw new Error(textOf(result) || "That didn't work. Try again.");
      return result.structuredContent || {};
    });
  }
  function applyContext(ctx) {
    if (!ctx) return;
    try {
      if (ctx.theme && M.applyDocumentTheme) M.applyDocumentTheme(ctx.theme);
      if (ctx.styles && ctx.styles.variables && M.applyHostStyleVariables) M.applyHostStyleVariables(ctx.styles.variables);
      if (ctx.styles && ctx.styles.css && ctx.styles.css.fonts && M.applyHostFonts) M.applyHostFonts(ctx.styles.css.fonts);
    } catch (e) { /* host styling is best-effort */ }
  }

  // ── Building blocks ───────────────────────────────────────────────────────
  function header(kicker, title, meta) {
    return h("header", { class: "head" },
      kicker ? h("p", { class: "kicker", text: kicker }) : null,
      title ? h("h2", { text: title }) : null,
      meta ? h("p", { class: "muted small", text: meta }) : null);
  }
  function notice(text, tone) { return h("div", { class: "notice " + (tone || ""), role: tone === "danger" ? "alert" : "status", text: text }); }
  function loading() { return h("div", { class: "loading", "aria-label": "Loading from Learnrithm" }, h("div", { class: "skeleton wide" }), h("div", { class: "skeleton" }), h("div", { class: "skeleton" })); }
  function progressBar(percent, label) {
    var value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    var fill = h("div", { class: "bar-fill" });
    fill.style.width = value + "%";
    return h("div", { class: "bar", role: "progressbar", "aria-valuenow": value, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": label || "Progress" }, fill);
  }
  function viewButton(url, label, secondary) {
    return url ? h("button", { class: secondary ? "btn" : "btn btn-primary", onclick: function () { openLink(url); } }, label || "View on Learnrithm") : null;
  }
  function section(title, items) {
    return h("section", { class: "section" }, h("h3", { class: "section-title", text: title }), items);
  }

  // ── Views ─────────────────────────────────────────────────────────────────
  function courseCard(course, isPublic) {
    var pct = typeof course.progressPercent === "number" ? course.progressPercent : null;
    var label = isPublic ? "Preview on Learnrithm" : pct !== null && pct > 0 && pct < 100 ? "Continue on Learnrithm" : "Open on Learnrithm";
    return h("article", { class: "card" },
      h("div", { class: "card-head" }, h("h3", { text: course.title || "Untitled course" }), course.difficulty ? h("span", { class: "chip", text: course.difficulty }) : null),
      course.mainTopic && course.mainTopic !== course.title ? h("p", { class: "muted small", text: course.mainTopic }) : null,
      pct !== null ? [progressBar(pct, course.title + " progress"), h("p", { class: "muted small", text: Math.round(pct) + "% complete" + (course.lessons ? " · " + course.lessons.completed + " of " + course.lessons.total + " lessons" : "") })] : null,
      h("div", { class: "actions" }, viewButton(course.viewUrl, label)));
  }
  function lessonRow(lesson) {
    return h("div", { class: "row" },
      h("div", { class: "row-main" }, h("h3", { text: lesson.title }), h("p", { class: "muted small", text: "Module " + lesson.module + " · Lesson " + lesson.lesson + (lesson.courseTitle ? " · " + lesson.courseTitle : "") })),
      h("button", { class: "btn", onclick: function () { ask("Let's study the Learnrithm lesson “" + lesson.title + "” (topicId " + lesson.topicId + ")."); } }, "Study this"));
  }
  function viewCourses(d) {
    var parts = [];
    var mine = d.courses || d.myCourses || [];
    if (mine.length) parts.push(section("Your courses", h("div", { class: "grid" }, mine.map(function (c) { return courseCard(c, false); }))));
    if (d.myLessons && d.myLessons.length) parts.push(section("Lessons in your courses", h("div", { class: "stack" }, d.myLessons.map(lessonRow))));
    if (d.publicCourses && d.publicCourses.length) parts.push(section("Public Learnrithm courses", h("div", { class: "grid" }, d.publicCourses.map(function (c) { return courseCard(c, true); }))));
    if (!parts.length) parts.push(notice(d.query ? "Nothing on Learnrithm matches “" + d.query + "” yet." : "No courses yet. Create one on Learnrithm to see it here.", "muted"));
    render(h("div", null, parts));
  }

  function viewLesson(d) {
    var paragraphs = String(d.lessonText || "").split(/\n{2,}/).filter(function (p) { return p.trim(); });
    var body = h("div", { class: "lesson-body" }, paragraphs.map(function (p) { return h("p", { text: p }); }));
    var toggle = null;
    if (paragraphs.length > 3) {
      body.classList.add("collapsed");
      toggle = h("button", { class: "link", "aria-expanded": "false" }, "Read the whole lesson");
      toggle.addEventListener("click", function () {
        var open = !body.classList.toggle("collapsed");
        toggle.textContent = open ? "Show less" : "Read the whole lesson";
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
      });
    }
    var status = h("p", { class: "muted small", role: "status" });
    var completeBtn = d.course && d.course.ownedByLearner && !d.completed ? h("button", { class: "btn btn-primary" }, "Mark lesson complete") : null;
    if (completeBtn) {
      completeBtn.addEventListener("click", function () {
        completeBtn.disabled = true;
        status.textContent = "Saving to Learnrithm…";
        callTool("complete_topic", { topicId: d.topicId }).then(function (r) {
          completeBtn.parentNode && completeBtn.parentNode.removeChild(completeBtn);
          status.textContent = "Lesson complete." + (r.quizRequired ? " A quiz comes next." : "") + " ";
          if (r.nextLesson) {
            append(status, h("button", { class: "link", onclick: function () { ask("Let's continue with the next Learnrithm lesson: “" + r.nextLesson.title + "” (topicId " + r.nextLesson.topicId + ")."); } }, "Next: " + r.nextLesson.title));
          }
          tellModel("The learner marked the Learnrithm lesson “" + d.title + "” complete.");
        }).catch(function (e) { status.textContent = e.message; completeBtn.disabled = false; });
      });
    }
    render(h("div", { class: "stack" },
      header(d.course && d.course.title ? d.course.title : "Lesson", d.title, "Module " + d.module + " · Lesson " + d.lesson + (d.completed ? " · Completed" : "")),
      d.lessonAvailable === false ? notice(d.lessonText, "muted") : [body, toggle],
      h("div", { class: "actions" },
        completeBtn,
        d.videoUrl ? h("button", { class: "btn", onclick: function () { openLink(d.videoUrl); } }, "Watch the video") : null,
        // Only one primary action: when "Mark complete" is offered, the link steps back.
        viewButton(d.viewUrl, d.course && d.course.ownedByLearner ? "Open on Learnrithm" : "View on Learnrithm", !!completeBtn)),
      status));
  }

  function viewQuiz(d) {
    var questions = (d.questions || []).filter(function (q) { return q && q.question; });
    if (!questions.length) { render(h("div", { class: "stack" }, header("Practice quiz", d.topic, null), notice(d.note || "No Learnrithm questions for this topic yet.", "muted"))); return; }
    var state = { index: 0, answers: [] };
    var started = Date.now();
    function choose(answer) {
      var q = questions[state.index];
      state.answers[state.index] = { answer: answer == null ? "" : answer, correct: answer != null && same(answer, q.correctAnswer) };
      screen();
    }
    function screen() {
      if (state.index >= questions.length) { summary(); return; }
      var q = questions[state.index];
      var answered = state.answers[state.index];
      var options = q.options && q.options.length ? q.options : null;
      var choices = options ? options.map(function (option, i) {
        var cls = "option";
        if (answered) { if (same(option, q.correctAnswer)) cls += " correct"; else if (option === answered.answer) cls += " wrong"; }
        return h("button", { class: cls, disabled: !!answered, onclick: function () { choose(option); } }, h("span", { class: "option-key", text: String.fromCharCode(65 + i) }), h("span", { text: option }));
      }) : (answered ? null : h("button", { class: "btn", onclick: function () { choose(null); } }, "Show the answer"));
      var feedback = answered ? h("div", { class: "feedback " + (answered.correct ? "good" : "bad"), role: "status" },
        h("strong", { text: answered.correct ? "Correct" : "Not quite" + (q.correctAnswer ? " — the answer is " + q.correctAnswer : "") }),
        q.explanation ? h("p", { text: q.explanation }) : null) : null;
      var last = state.index + 1 >= questions.length;
      render(h("div", { class: "stack" },
        header("Practice quiz" + (d.topic ? " · " + d.topic : ""), null, "Question " + (state.index + 1) + " of " + questions.length),
        progressBar((state.index / questions.length) * 100, "Quiz progress"),
        h("p", { class: "question", text: q.question }),
        h("div", { class: "options" }, choices),
        feedback,
        answered ? h("div", { class: "actions" }, h("button", { class: "btn btn-primary", onclick: function () { state.index += 1; screen(); } }, last ? "See my score" : "Next question")) : null));
    }
    function summary() {
      var score = state.answers.filter(function (a) { return a && a.correct; }).length;
      var status = h("p", { class: "muted small", role: "status" });
      var saveBtn = h("button", { class: "btn btn-primary" }, "Save to Learnrithm");
      saveBtn.addEventListener("click", function () {
        saveBtn.disabled = true;
        status.textContent = "Saving to Learnrithm…";
        callTool("submit_quiz_answers", {
          topic: d.topic || "Practice",
          timeSpentSeconds: Math.round((Date.now() - started) / 1000),
          questions: questions.map(function (q, i) {
            var a = state.answers[i] || { answer: "" };
            return { questionId: q.questionId, question: q.question, options: q.options, correctAnswer: q.correctAnswer, learnerAnswer: a.answer };
          })
        }).then(function (r) {
          saveBtn.textContent = "Saved";
          status.textContent = r.saved
            ? "Saved to Learnrithm" + (r.xpEarned ? " · +" + r.xpEarned + " XP" : "") + (r.leveledUp ? " · Level up!" : "")
            : (r.message || "Already saved to Learnrithm.");
          tellModel("The learner's in-chat Learnrithm quiz on " + (d.topic || "this topic") + " (" + score + "/" + questions.length + ") was saved to Learnrithm.");
        }).catch(function (e) { status.textContent = e.message; saveBtn.disabled = false; });
      });
      var retry = h("button", { class: "btn", onclick: function () { state = { index: 0, answers: [] }; started = Date.now(); screen(); } }, "Try again");
      render(h("div", { class: "stack" },
        header("Practice quiz" + (d.topic ? " · " + d.topic : ""), null, null),
        h("p", { class: "score" }, h("strong", { text: score + "/" + questions.length }), " correct"),
        progressBar((score / questions.length) * 100, "Score"),
        h("div", { class: "actions" }, saveBtn, retry),
        status));
      tellModel("The learner finished an in-chat Learnrithm quiz on " + (d.topic || "this topic") + ": " + score + "/" + questions.length + " correct.");
    }
    screen();
  }

  function tile(label, value) {
    var shown = value == null ? "–" : typeof value === "number" ? value.toLocaleString() : String(value);
    return h("div", { class: "tile" }, h("p", { class: "tile-value", text: shown }), h("p", { class: "muted small", text: label }));
  }
  function lastFourteenDays(entries) {
    var active = {};
    for (var i = 0; i < entries.length; i++) active[entries[i].date] = true;
    var cells = [];
    var count = 0;
    for (var back = 13; back >= 0; back--) {
      var day = new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
      if (active[day]) count += 1;
      cells.push(h("div", { class: "day" + (active[day] ? " on" : ""), title: day }));
    }
    return h("div", { class: "days", role: "img", "aria-label": "Studied on " + count + " of the last 14 days" }, cells);
  }
  function viewProgress(d) {
    var streak = d.streak || {};
    var totals = d.totals || {};
    render(h("div", { class: "stack" },
      header("Your Learnrithm progress", null, d.xpToNextLevel ? d.xpToNextLevel + " XP to level " + ((d.level || 0) + 1) : null),
      h("div", { class: "tiles" },
        tile("Level", d.level),
        tile("Day streak", streak.currentDays),
        tile("Total XP", d.xp),
        tile("Accuracy", (totals.overallAccuracyPercent || 0) + "%")),
      h("div", { class: "stack" }, h("p", { class: "muted small", text: "Last 14 days" }), lastFourteenDays(streak.last14Days || [])),
      h("p", { class: "muted small", text: (totals.quizzesTaken || 0) + " quizzes · " + (totals.questionsAnswered || 0) + " questions answered · longest streak " + (streak.longestDays || 0) + " days" }),
      d.badges && d.badges.length ? h("div", { class: "chips" }, d.badges.slice(0, 12).map(function (b) { return h("span", { class: "chip", text: b }); })) : null,
      h("div", { class: "actions" }, viewButton(d.viewUrl, "Open my dashboard"))));
  }
  function viewStreak(d) {
    if (!d.checkedIn) { render(h("div", { class: "stack" }, header("Daily streak", null, null), notice(d.message || "Nothing studied yet today.", "muted"))); return; }
    var days = d.currentStreakDays || 0;
    var line = d.streakExtended ? "Today counts. Your streak grew!" : d.streakRestarted ? "A new streak starts today." : "Today already counts toward your streak.";
    render(h("div", { class: "stack center" },
      h("p", { class: "kicker", text: "Daily streak" }),
      h("p", { class: "big", text: String(days) }),
      h("p", { text: (days === 1 ? "day" : "days") + " in a row. " + line }),
      h("p", { class: "muted small", text: "Longest streak: " + (d.longestStreakDays || 0) + " days" + (d.freezesLeft ? " · " + d.freezesLeft + " streak freeze" + (d.freezesLeft === 1 ? "" : "s") + " left" : "") }),
      h("div", { class: "actions center" }, viewButton(d.viewUrl, "Open my dashboard"))));
  }

  function viewNewCourse(d) {
    var left = typeof d.remainingFreeCourses === "number" ? " You have " + d.remainingFreeCourses + " free course" + (d.remainingFreeCourses === 1 ? "" : "s") + " left." : "";
    render(h("div", { class: "stack" },
      header("New course", d.topic, d.focus ? "Focus: " + d.focus : null),
      d.canCreate
        ? h("p", { text: "Learnrithm builds this course for you: confirm your level and focus, and it's ready in a minute or two." + left })
        : notice(d.message || "You've used the courses included in your plan.", "muted"),
      h("div", { class: "actions" }, viewButton(d.viewUrl, d.canCreate ? "Build it on Learnrithm" : "See plans"))));
  }

  // ── Course builds: create_course / get_course_status ─────────────────────
  // The card polls get_course_status itself while the course is building. A
  // newer tool result bumps buildPoll.token, which stops an older poll chain.
  var buildPoll = { token: 0, startedAt: 0 };
  var POLL_LIMIT_MS = 15 * 60 * 1000;
  function studyLesson(lesson, courseTitle) {
    ask("Let's study the Learnrithm lesson “" + lesson.title + "” (topicId " + lesson.topicId + ")" + (courseTitle ? " from my course “" + courseTitle + "”" : "") + ".");
  }
  function viewCourseBuild(d) {
    buildPoll.startedAt = Date.now();
    renderBuild(d, buildPoll.token, 0);
  }
  function renderBuild(d, token, failures) {
    var name = d.title || d.topic || "Your course";
    if (d.status === "generating" || d.status === "saving") {
      var pct = Math.round(Number(d.progressPercent) || 0);
      render(h("div", { class: "stack" },
        header("Building your course", name, "Learnrithm is planning the modules and writing every lesson. It usually takes a minute or two; you can keep chatting."),
        progressBar(pct, "Course build progress"),
        h("p", { class: "muted small", role: "status", text: (d.step || "Starting") + " · " + pct + "%" })));
      schedulePoll(d, token, failures);
      return;
    }
    if (d.status === "limit") {
      render(h("div", { class: "stack" },
        header("New course", name, null),
        notice(d.message || "You've used the courses included in your plan.", "muted"),
        h("div", { class: "actions" }, viewButton(d.viewUrl, "See plans"))));
      return;
    }
    if (d.status !== "ready" || !d.course) {
      render(h("div", { class: "stack" },
        header("Course build", name, null),
        notice(d.message || "Learnrithm couldn't build this course.", "danger"),
        h("div", { class: "actions" },
          h("button", { class: "btn btn-primary", onclick: function () { ask("Please try building the Learnrithm course on “" + (d.topic || name) + "” again."); } }, "Try again"),
          viewButton(d.viewUrl, "Build it on Learnrithm", true))));
      return;
    }
    var c = d.course;
    var first = d.firstLesson;
    var shown = c.modules || [];
    var hidden = (c.moduleCount || 0) - shown.length;
    render(h("div", { class: "stack" },
      header("New Learnrithm course", c.title, c.moduleCount + " modules · " + c.lessonCount + " lessons" + (c.difficulty ? " · " + c.difficulty : "")),
      c.description ? h("p", { text: c.description }) : null,
      h("div", { class: "modules" }, shown.map(function (m, i) {
        return h("div", { class: "module" },
          h("h3", { text: "Module " + (i + 1) + (m.title ? ": " + m.title : "") }),
          h("ol", { class: "lessons" }, (m.lessons || []).map(function (lesson) {
            return h("li", null,
              h("span", { class: "lesson-n", text: lesson.module + "." + lesson.lesson }),
              h("button", { class: "link", onclick: function () { studyLesson(lesson, c.title); } }, lesson.title));
          })));
      })),
      hidden > 0 ? h("p", { class: "muted small", text: "+" + hidden + " more module" + (hidden === 1 ? "" : "s") + " on Learnrithm" }) : null,
      h("div", { class: "actions" },
        first ? h("button", { class: "btn btn-primary", onclick: function () { studyLesson(first, c.title); } }, "Start the first lesson") : null,
        // Only one primary action: with "Start the first lesson" offered, the link steps back.
        viewButton(c.viewUrl, "Open on Learnrithm", !!first))));
  }
  function schedulePoll(d, token, failures) {
    if (!d.jobId) return;
    if (Date.now() - buildPoll.startedAt > POLL_LIMIT_MS) {
      append(root.firstChild, notice("Still building. Ask me to check on the course in a moment.", "muted"));
      return;
    }
    var delay = Math.max(2, Math.min(30, Number(d.pollAfterSeconds) || 5)) * 1000 * (failures + 1);
    setTimeout(function () {
      if (token !== buildPoll.token) return;
      callTool("get_course_status", { jobId: d.jobId }).then(function (next) {
        if (token !== buildPoll.token) return;
        if (next.status === "ready" && next.course) {
          tellModel("The Learnrithm course “" + next.course.title + "” is ready: " + next.course.moduleCount + " modules, " + next.course.lessonCount + " lessons." +
            (next.firstLesson ? " First lesson: “" + next.firstLesson.title + "” (topicId " + next.firstLesson.topicId + ")." : ""));
        } else if (next.status === "failed") {
          tellModel("Building the Learnrithm course on “" + (d.topic || d.title) + "” failed: " + (next.message || "unknown error"));
        }
        renderBuild(next, token, 0);
      }).catch(function () {
        if (token !== buildPoll.token) return;
        if (failures >= 4) {
          append(root.firstChild, notice("Lost touch with Learnrithm. Ask me to check on the course.", "muted"));
          return;
        }
        schedulePoll(d, token, failures + 1);
      });
    }, delay);
  }

  function viewFor(result) {
    var hinted = result._meta && result._meta["learnrithm/view"];
    if (hinted) return hinted;
    var d = result.structuredContent || {};
    if (Array.isArray(d.questions)) return "quiz";
    if (typeof d.lessonText === "string") return "lesson";
    if (d.courses || d.myCourses || d.publicCourses) return "courses";
    if ("checkedIn" in d) return "streak";
    if ("canCreate" in d) return "newcourse";
    if ("jobId" in d && "status" in d) return "coursebuild";
    if ("level" in d && "xp" in d) return "progress";
    return "text";
  }
  var views = { courses: viewCourses, lesson: viewLesson, quiz: viewQuiz, progress: viewProgress, streak: viewStreak, newcourse: viewNewCourse, coursebuild: viewCourseBuild };
  function show(result) {
    if (!result) return;
    buildPoll.token += 1; // any new result stops an older course-build poll
    if (result.isError) { render(notice(textOf(result) || "Learnrithm couldn't load this.", "danger")); return; }
    var view = views[viewFor(result)];
    if (view) view(result.structuredContent || {});
    else render(notice(textOf(result), "muted"));
  }

  app.ontoolinput = function () { render(loading()); };
  app.ontoolresult = show;
  app.ontoolcancelled = function () { render(notice("Cancelled.", "muted")); };
  app.onhostcontextchanged = applyContext;
  render(loading());
  app.connect().then(function () { applyContext(app.getHostContext()); }).catch(function () {
    render(notice("This Learnrithm card couldn't connect to the chat.", "danger"));
  });
})();
`;

let cachedHtml: string | undefined;

/** The full card document. `runtime` is injectable for tests (defaults to the real MCP Apps runtime). */
export function renderCardHtml(runtime?: string): string {
  if (!runtime && cachedHtml) return cachedHtml;
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Learnrithm</title>' +
    `<style>${CARD_CSS}</style></head><body><main id="app" aria-live="polite"></main>` +
    `<script>${runtime ?? appsRuntimeScript()}</script>` +
    `<script>${inlineSafe(CARD_SCRIPT.replace("__APPS_GLOBAL__", APPS_RUNTIME_GLOBAL))}</script>` +
    "</body></html>";
  if (!runtime) cachedHtml = html;
  return html;
}
