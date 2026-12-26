'use strict';
/**
 * learnrithm: the Learnrithm AI tutor for your app. Server side only
 * (Node 18+): your API key is a secret and must never reach a browser.
 *
 *   const Learnrithm = require('learnrithm');
 *   const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
 *   const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });
 */
const DEFAULT_BASE_URL = 'https://api.learnrithm.com';

class LearnrithmError extends Error {
  constructor(message, code, status, requestId) {
    super(message);
    this.name = 'LearnrithmError';
    this.code = code;
    this.status = status;
    /** The id of the refused request: it is in your error log (kito.errors()) and is what to quote to support. */
    this.requestId = requestId || null;
  }
}

function chatBody(input, options) {
  const o = options || {};
  const body = Array.isArray(input) ? { messages: input } : { message: String(input) };
  if (o.user) body.user = o.user;
  if (o.context) body.context = o.context;
  if (o.session) body.session_id = o.session;
  if (o.level) body.level = o.level;
  if (o.weakTopics) body.weak_topics = o.weakTopics;
  if (o.maxTokens) body.max_tokens = o.maxTokens;
  return body;
}

class Learnrithm {
  /**
   * @param {string} apiKey  Your secret key (lrn_live_…). Defaults to process.env.LEARNRITHM_API_KEY.
   * @param {{ baseUrl?: string }} [options]
   */
  constructor(apiKey, options) {
    this.apiKey = apiKey || process.env.LEARNRITHM_API_KEY;
    if (!this.apiKey) throw new LearnrithmError('Missing API key. Pass it in or set LEARNRITHM_API_KEY.', 'missing_api_key', 0);
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      throw new LearnrithmError('learnrithm runs on your server only. Never put your API key in browser code.', 'browser_not_supported', 0);
    }
    this.baseUrl = ((options && options.baseUrl) || DEFAULT_BASE_URL).replace(/\/$/, '');
  }

  async _request(method, path, body) {
    const res = await fetch(this.baseUrl + '/v1' + path, {
      method,
      headers: { Authorization: 'Bearer ' + this.apiKey, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let error = {};
      try {
        error = (await res.json()).error || {};
      } catch (e) {
        /* non-JSON error body */
      }
      throw new LearnrithmError(error.message || 'Request failed (' + res.status + ')', error.code || 'request_failed', res.status, error.request_id || res.headers.get('x-request-id'));
    }
    return res;
  }

  /**
   * Ask the tutor. `input` is a question, or a [{ role, content }] conversation.
   * Options: user (required), session (an id of yours: Kito then remembers the
   * conversation), level ("JAMB", "Grade 8"…), weakTopics, context.
   * Returns { reply, suggested_topics, weak_topics, session_id, usage, cost_usd, id }.
   */
  async ask(input, options) {
    return (await this._request('POST', '/chat', chatBody(input, options))).json();
  }

  /** Same as ask(), but yields the answer piece by piece: `for await (const text of kito.stream(...))`. */
  async *stream(input, options) {
    const res = await this._request('POST', '/chat', { ...chatBody(input, options), stream: true });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const event of events) {
        if (!event.startsWith('data: ')) continue;
        const data = JSON.parse(event.slice(6));
        if (data.type === 'delta') yield data.text;
        if (data.type === 'error') throw new LearnrithmError(data.message, data.code, 502);
      }
    }
  }

  /** One-hour token for the drop-in chat widget, for one student. `user` is an id or { id, email, name }. */
  async createWidgetToken(user) {
    return (await this._request('POST', '/widget-tokens', { user })).json();
  }
  /** Older name for createWidgetToken. */
  async createSession(user) {
    return this.createWidgetToken(user);
  }

  /** The saved messages of a conversation started with the `session` option. */
  async session(id) {
    return (await this._request('GET', '/sessions/' + encodeURIComponent(id))).json();
  }
  /** Forget a saved conversation. */
  async endSession(id) {
    return (await this._request('DELETE', '/sessions/' + encodeURIComponent(id))).json();
  }
  /** Topics a student finds hard (sent by you, or picked up in chat). */
  async weakTopics(userId) {
    return (await this._request('GET', '/weak-topics/' + encodeURIComponent(userId))).json();
  }
  /** Remove one weak topic (pass `topic`), or clear the student's list. */
  async clearWeakTopics(userId, topic) {
    return (await this._request('DELETE', '/weak-topics/' + encodeURIComponent(userId), topic ? { topic } : {})).json();
  }

  /**
   * Turn a student's notes into practice questions. `source` is { text } or
   * { file, filename } where file is a Buffer, Blob or Uint8Array (PDF, DOCX, TXT, MD).
   * Options: user (required), questions (default 10), difficulty, level, topic.
   */
  async createQuestions(source, options) {
    const o = options || {};
    const user = typeof o.user === 'string' ? o.user : o.user && o.user.id;
    if (source && source.file) {
      const form = new FormData();
      form.append('user_id', user || '');
      if (o.questions) form.append('num_questions', String(o.questions));
      if (o.difficulty) form.append('difficulty', o.difficulty);
      if (o.level) form.append('level', o.level);
      if (o.topic) form.append('topic', o.topic);
      if (o.videos === false) form.append('videos', 'false');
      const blob = source.file instanceof Blob ? source.file : new Blob([source.file]);
      form.append('file', blob, source.filename || 'notes.pdf');
      return (await this._request('POST', '/documents', form)).json();
    }
    return (await this._request('POST', '/documents', { user: o.user, text: source && source.text, filename: source && source.filename, num_questions: o.questions, difficulty: o.difficulty, level: o.level, topic: o.topic, videos: o.videos })).json();
  }
  /** The questions written for a document. */
  async questions(documentId) {
    return (await this._request('GET', '/questions?document_id=' + encodeURIComponent(documentId))).json();
  }
  /** Score a student's answers: [{ question_id, answer }]. Returns score, explanations and updated mastery. */
  async submitAnswers(user, answers) {
    return (await this._request('POST', '/attempts', { user, answers })).json();
  }
  /** Report results from YOUR OWN tests: [{ concept, correct | score, difficulty?, choices?, at? }]. */
  async recordResults(user, results) {
    return (await this._request('POST', '/evidence', { user, results })).json();
  }
  /** What a student has learned, still remembers, and should do next. */
  async mastery(userId) {
    return (await this._request('GET', '/users/' + encodeURIComponent(userId) + '/mastery')).json();
  }
  /** Across all your students: hardest concepts, who needs help, reviews due. */
  async insights() {
    return (await this._request('GET', '/insights')).json();
  }
  /** Have a course written for a student from a topic, notes text or a document id. Returns at once; poll course(id) until status is "ready". */
  async createCourse(user, options) {
    return (await this._request('POST', '/courses', Object.assign({ user }, options))).json();
  }
  /** One course with its modules, lessons and the student's progress. */
  async course(courseId) {
    return (await this._request('GET', '/courses/' + encodeURIComponent(courseId))).json();
  }
  /** A student's courses, newest first. */
  async courses(userId) {
    return (await this._request('GET', '/courses' + (userId ? '?user=' + encodeURIComponent(userId) : ''))).json();
  }
  /** Mark a lesson finished. Pass options.answer to score the lesson's check question (counts toward mastery). */
  async completeLesson(courseId, lessonId, options) {
    return (await this._request('POST', '/courses/' + encodeURIComponent(courseId) + '/progress', Object.assign({ lesson_id: lessonId }, options))).json();
  }
  async deleteCourse(courseId) {
    return (await this._request('DELETE', '/courses/' + encodeURIComponent(courseId))).json();
  }
  /** Days in a row this student has studied. Counted automatically from chats, answers and lessons. */
  async streak(userId) {
    return (await this._request('GET', '/users/' + encodeURIComponent(userId) + '/streak')).json();
  }
  /** Count today for learning that happened outside Learnrithm. options.timezone is an IANA name such as "Africa/Lagos". */
  async checkInStreak(userId, options) {
    return (await this._request('POST', '/users/' + encodeURIComponent(userId) + '/streak/check-in', options || {})).json();
  }
  /** Give the questions of a document to a list of students: { title, document_id, user_ids, due_at?, instructions?, num_questions? }. */
  async createAssignment(assignment) {
    return (await this._request('POST', '/assignments', assignment)).json();
  }
  /** One assignment with its questions and each student's status and score. */
  async assignment(assignmentId) {
    return (await this._request('GET', '/assignments/' + encodeURIComponent(assignmentId))).json();
  }
  /** All assignments, or one student's when userId is given. */
  async assignments(userId) {
    return (await this._request('GET', '/assignments' + (userId ? '?user=' + encodeURIComponent(userId) : ''))).json();
  }
  /** Hand in a student's answers: [{ question_id, answer }]. Once per student. */
  async submitAssignment(assignmentId, user, answers) {
    return (await this._request('POST', '/assignments/' + encodeURIComponent(assignmentId) + '/submissions', { user, answers })).json();
  }
  async deleteAssignment(assignmentId) {
    return (await this._request('DELETE', '/assignments/' + encodeURIComponent(assignmentId))).json();
  }
  /** What is worth telling a student now (or, with no userId, every student who has something). You send it; we only work it out. */
  async notifications(userId) {
    return (await this._request('GET', userId ? '/users/' + encodeURIComponent(userId) + '/notifications' : '/notifications')).json();
  }
  /** Flashcards written for a student from { topic } | { document_id } | { text }. options: num_cards, level. */
  async createFlashcards(user, options) {
    return (await this._request('POST', '/flashcards', Object.assign({ user }, options))).json();
  }
  /** The cards this student should see now, most urgent first. options: deck_id, limit. */
  async dueFlashcards(userId, options) {
    const o = options || {};
    return (await this._request('GET', '/flashcards/due?user=' + encodeURIComponent(userId) + (o.deck_id ? '&deck_id=' + encodeURIComponent(o.deck_id) : '') + (o.limit ? '&limit=' + o.limit : ''))).json();
  }
  /** Record how well the student recalled a card: 'again' | 'hard' | 'good' | 'easy'. */
  async reviewFlashcard(cardId, rating) {
    return (await this._request('POST', '/flashcards/cards/' + encodeURIComponent(cardId) + '/review', { rating })).json();
  }
  async flashcardDeck(deckId) {
    return (await this._request('GET', '/flashcards/decks/' + encodeURIComponent(deckId))).json();
  }
  async flashcardDecks(userId) {
    return (await this._request('GET', '/flashcards' + (userId ? '?user=' + encodeURIComponent(userId) : ''))).json();
  }
  /** Explain the question in a photo. image: a Blob, Buffer or Uint8Array (JPEG, PNG or WebP, up to 8 MB). options: user, note, level. */
  async snap(image, options) {
    const o = options || {};
    const form = new FormData();
    form.append('user_id', typeof o.user === 'string' ? o.user : (o.user && o.user.id) || '');
    if (o.note) form.append('note', o.note);
    if (o.level) form.append('level', o.level);
    form.append('image', image instanceof Blob ? image : new Blob([image]), o.filename || 'question.jpg');
    return (await this._request('POST', '/snap', form)).json();
  }
  /** Start a timed exam: { document_ids, duration_minutes, num_questions?, exam?, pass_percent?, title? }. The questions come back without answers. */
  async startExam(user, options) {
    return (await this._request('POST', '/exams', Object.assign({ user }, options))).json();
  }
  /** Hand in an exam: [{ question_id, answer }]. Once per exam. Returns the marked paper. */
  async submitExam(examId, answers) {
    return (await this._request('POST', '/exams/' + encodeURIComponent(examId) + '/submit', { answers })).json();
  }
  async exam(examId) {
    return (await this._request('GET', '/exams/' + encodeURIComponent(examId))).json();
  }
  async exams(userId) {
    return (await this._request('GET', '/exams' + (userId ? '?user=' + encodeURIComponent(userId) : ''))).json();
  }
  /** A day-by-day plan to an exam: { exam_date: 'YYYY-MM-DD', topics?, document_id?, daily_minutes?, rest_days?, timezone?, exam? }. */
  async createStudyPlan(user, options) {
    return (await this._request('POST', '/study-plans', Object.assign({ user }, options))).json();
  }
  async studyPlan(planId) {
    return (await this._request('GET', '/study-plans/' + encodeURIComponent(planId))).json();
  }
  /** Today's tasks, plus anything from earlier days that was not done. */
  async studyPlanToday(planId) {
    return (await this._request('GET', '/study-plans/' + encodeURIComponent(planId) + '/today')).json();
  }
  async completeStudyTask(planId, taskId, completed) {
    return (await this._request('POST', '/study-plans/' + encodeURIComponent(planId) + '/tasks/' + encodeURIComponent(taskId), { completed: completed !== false })).json();
  }

  /** Messages, tokens and cost per day. */
  async usage(options) {
    return (await this._request('GET', '/usage' + query(options))).json();
  }
  /** Request logs, newest first. Options: { limit, before, user }. */
  async logs(options) {
    return (await this._request('GET', '/logs' + query(options))).json();
  }
  /** Your webhook: address, whether a secret exists, the events you are subscribed to, and recent deliveries. */
  async webhook() {
    return (await this._request('GET', '/webhook')).json();
  }
  /**
   * Set the address your server receives events on, the events you want, or both:
   * setWebhook({ url: 'https://…', events: ['course.ready', 'credits.low'] }). events: '*' means all.
   * The first time, the answer carries "secret" (whsec_…): keep it in your server environment.
   */
  async setWebhook(options) {
    return (await this._request('POST', '/webhook', options || {})).json();
  }
  /** A new signing secret. The old one stops working at once. */
  async rotateWebhookSecret() {
    return (await this._request('POST', '/webhook/rotate', {})).json();
  }
  /** Sends a "ping" event to your address and says whether your server accepted it. */
  async testWebhook() {
    return (await this._request('POST', '/webhook/test', {})).json();
  }
  async removeWebhook() {
    return (await this._request('DELETE', '/webhook')).json();
  }
  /** Requests of yours that the API refused, newest first, with a count per error code. Options: { days, limit, before, code }. */
  async errors(options) {
    return (await this._request('GET', '/errors' + query(options))).json();
  }
  /** Your students: email, name, messages, tokens and cost each. Options: { limit, offset, sort }. */
  async users(options) {
    return (await this._request('GET', '/users' + query(options))).json();
  }
  /** One student, with their recent requests. */
  async user(id) {
    return (await this._request('GET', '/users/' + encodeURIComponent(id))).json();
  }
  /** API credit balance and recent top-ups. */
  async balance() {
    return (await this._request('GET', '/balance')).json();
  }
  /** Start a top-up; open the returned checkout_url to pay. */
  async addCredits(amountUsd) {
    return (await this._request('POST', '/billing/checkout', { amount_usd: amountUsd })).json();
  }
}

function query(options) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options || {})) if (value !== undefined && value !== null) params.set(key, String(value));
  const text = params.toString();
  return text ? '?' + text : '';
}

Learnrithm.LearnrithmError = LearnrithmError;
Learnrithm.Learnrithm = Learnrithm;
Learnrithm.default = Learnrithm;
module.exports = Learnrithm;
