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
  constructor(message, code, status) {
    super(message);
    this.name = 'LearnrithmError';
    this.code = code;
    this.status = status;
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
      headers: { Authorization: 'Bearer ' + this.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let error = {};
      try {
        error = (await res.json()).error || {};
      } catch (e) {
        /* non-JSON error body */
      }
      throw new LearnrithmError(error.message || 'Request failed (' + res.status + ')', error.code || 'request_failed', res.status);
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

  /** Messages, tokens and cost per day. */
  async usage(options) {
    return (await this._request('GET', '/usage' + query(options))).json();
  }
  /** Request logs, newest first. Options: { limit, before, user }. */
  async logs(options) {
    return (await this._request('GET', '/logs' + query(options))).json();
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
