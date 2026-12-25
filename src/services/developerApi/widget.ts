/**
 * The embeddable Kito chat widget, served as static strings (no build step).
 *
 *   WIDGET_JS   loader a partner puts on their page; adds the Kito launcher
 *               and an iframe pointing at /developers/widget/frame.
 *   FRAME_HTML  the chat panel, served from OUR origin, so the page it is
 *   FRAME_JS    embedded in can never read the conversation or the token.
 *   kitoSvg()   the Kito mascot (same drawing as the apps' Mascot component).
 *   DEMO_HTML   a pretend partner site for demos.
 *
 * Look: the Learnrithm palette and type from the web app's globals.css
 * (brand blue #0269e0, ink #0a0910, warm off-white #faf9f6, hairline #e1e1e2,
 * 12px radius, Syne body / Urbanist headings). The thinking shimmer and the
 * blur-in of streamed words follow the Rare UI components the web app uses
 * (components/rareui: ai-status, streaming-response), redone in plain CSS.
 *
 * The widget only ever holds a one-hour session token (lrn_sess_…) that the
 * partner's server minted for one student; the secret key never reaches a
 * browser. All text is written with textContent, never innerHTML.
 * `#ad-slot` is reserved and empty: sponsored placements go there later.
 */

const INK = '#0A0910';
const BLUE = '#0269E0';
const BLUE_DARK = '#0254B3';
const CREAM = '#FFF6E5';
const SCARF = '#198754';
const BLUSH = '#FF9BB0';

const eye = (x: number) =>
  `<ellipse cx="${x}" cy="118" rx="16.5" ry="20" fill="#fff"/><ellipse cx="${x + 2}" cy="120" rx="10" ry="12" fill="${INK}"/><circle cx="${x + 5.5}" cy="115" r="3.8" fill="#fff"/>`;
const arm = (x: number) =>
  `<path d="M${x} 218 L${x} 250" stroke="${BLUE_DARK}" stroke-width="23" stroke-linecap="round"/><path d="M${x} 218 L${x} 250" stroke="${BLUE}" stroke-width="17" stroke-linecap="round"/><path d="M${x} 250 L${x} 278" stroke="${BLUE_DARK}" stroke-width="23" stroke-linecap="round"/><path d="M${x} 250 L${x} 278" stroke="${BLUE}" stroke-width="17" stroke-linecap="round"/><circle cx="${x}" cy="280" r="13.5" fill="${CREAM}"/>`;

const KITO_HEAD = `<g class="k-head"><path d="M70 96 L78 22 L138 64 Z" fill="${BLUE}" stroke="${BLUE}" stroke-width="16" stroke-linejoin="round"/><path d="M86 78 L88 44 L116 64 Z" fill="${CREAM}" stroke="${CREAM}" stroke-width="6" stroke-linejoin="round"/><path d="M230 96 L222 22 L162 64 Z" fill="${BLUE}" stroke="${BLUE}" stroke-width="16" stroke-linejoin="round"/><path d="M214 78 L212 44 L184 64 Z" fill="${CREAM}" stroke="${CREAM}" stroke-width="6" stroke-linejoin="round"/><path d="M150 52 Q250 52 252 128 Q250 196 150 204 Q50 196 48 128 Q50 52 150 52 Z" fill="${BLUE}"/><path d="M48 132 Q70 150 104 140 Q128 132 150 150 Q172 132 196 140 Q230 150 252 132 Q248 196 150 204 Q52 196 48 132 Z" fill="${CREAM}"/>${eye(112)}${eye(188)}<path d="M138 150 Q150 144 162 150 Q158 162 150 164 Q142 162 138 150Z" fill="${INK}"/><path d="M140 176 Q150 186 160 176" fill="none" stroke="${INK}" stroke-width="4.5" stroke-linecap="round"/><ellipse cx="84" cy="156" rx="11" ry="7" fill="${BLUSH}" opacity=".75"/><ellipse cx="216" cy="156" rx="11" ry="7" fill="${BLUSH}" opacity=".75"/></g>`;

const KITO_BODY = `<ellipse cx="150" cy="286" rx="82" ry="9" fill="${INK}" opacity=".09"/><path d="M196 236 Q268 244 262 180 Q258 150 232 158 Q250 190 196 206 Z" fill="${BLUE}" stroke="${BLUE}" stroke-width="10" stroke-linejoin="round"/><path d="M262 182 Q260 152 234 158 Q246 170 244 186 Z" fill="${CREAM}" stroke="${CREAM}" stroke-width="8" stroke-linejoin="round"/><path d="M104 272 Q92 196 150 192 Q208 196 196 272 Z" fill="${BLUE}" stroke="${BLUE}" stroke-width="10" stroke-linejoin="round"/><ellipse cx="150" cy="246" rx="30" ry="32" fill="${CREAM}"/><ellipse cx="120" cy="272" rx="24" ry="12" fill="${BLUE_DARK}"/><ellipse cx="180" cy="272" rx="24" ry="12" fill="${BLUE_DARK}"/><ellipse cx="120" cy="275" rx="12" ry="5" fill="${CREAM}"/><ellipse cx="180" cy="275" rx="12" ry="5" fill="${CREAM}"/><path d="M102 198 Q150 222 198 198 L200 214 Q150 240 100 214 Z" fill="${SCARF}" stroke="${SCARF}" stroke-width="6" stroke-linejoin="round"/><path d="M180 214 L192 250 L170 244 Z" fill="${SCARF}" stroke="${SCARF}" stroke-width="6" stroke-linejoin="round"/>`;

/** Kito, the Learnrithm fox. `head` crops to the face for avatars and the launcher. */
export function kitoSvg(part: 'full' | 'head' = 'full'): string {
  return part === 'head'
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="34 8 232 208" role="img" aria-label="Kito">${KITO_HEAD}</svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" role="img" aria-label="Kito">${KITO_BODY}${KITO_HEAD}${arm(114)}${arm(186)}</svg>`;
}

export const WIDGET_JS = String.raw`(function () {
  if (window.Learnrithm && window.Learnrithm.__loaded) return;
  var script = document.currentScript;
  var base = new URL(script.src).origin;
  var cfg = {
    token: script.getAttribute('data-token') || '',
    color: script.getAttribute('data-color') || '',
    title: script.getAttribute('data-title') || '',
    position: script.getAttribute('data-position') === 'left' ? 'left' : 'right'
  };
  var frame, bubble, ready = false, open = false;

  function partnerId(token) {
    try {
      var part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(part)).pid || '';
    } catch (e) { return ''; }
  }
  function push() {
    if (ready && frame && cfg.token) {
      frame.contentWindow.postMessage({ type: 'lrn-init', token: cfg.token, color: cfg.color, title: cfg.title }, base);
    }
  }
  function toggle(next) {
    open = typeof next === 'boolean' ? next : !open;
    if (frame) {
      frame.style.opacity = open ? '1' : '0';
      frame.style.transform = open ? 'translateY(0) scale(1)' : 'translateY(8px) scale(.98)';
      frame.style.pointerEvents = open ? 'auto' : 'none';
      frame.style.visibility = open ? 'visible' : 'hidden';
    }
    if (bubble) bubble.setAttribute('aria-expanded', String(open));
  }
  function mount() {
    if (frame || !cfg.token) return;
    var side = cfg.position + ':20px;';
    bubble = document.createElement('button');
    bubble.type = 'button';
    bubble.setAttribute('aria-label', 'Chat with Kito, your AI tutor');
    bubble.setAttribute('aria-expanded', 'false');
    bubble.style.cssText = 'position:fixed;bottom:20px;' + side + 'width:60px;height:60px;border-radius:50%;border:1px solid #e1e1e2;cursor:pointer;padding:7px 7px 3px;z-index:2147483000;background:#fff;box-shadow:0 8px 24px rgba(10,9,16,.14);transition:transform .2s cubic-bezier(.34,1.56,.64,1)';
    var face = document.createElement('img');
    face.src = base + '/developers/widget/kito-head.svg';
    face.alt = '';
    face.style.cssText = 'width:100%;height:100%;display:block';
    bubble.appendChild(face);
    bubble.addEventListener('mouseenter', function () { bubble.style.transform = 'scale(1.06)'; });
    bubble.addEventListener('mouseleave', function () { bubble.style.transform = 'scale(1)'; });
    bubble.addEventListener('click', function () { toggle(); });
    frame = document.createElement('iframe');
    frame.title = 'Kito, AI tutor';
    frame.src = base + '/developers/widget/frame?p=' + encodeURIComponent(partnerId(cfg.token));
    frame.style.cssText = 'position:fixed;bottom:92px;' + side + 'width:384px;max-width:calc(100vw - 24px);height:580px;max-height:calc(100vh - 112px);border:1px solid #e1e1e2;border-radius:16px;z-index:2147483000;box-shadow:0 16px 48px rgba(10,9,16,.16);background:#fff;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(8px) scale(.98);transform-origin:bottom ' + cfg.position + ';transition:opacity .2s ease,transform .2s cubic-bezier(.4,0,.2,1)';
    frame.addEventListener('load', function () { ready = true; push(); });
    document.body.appendChild(frame);
    document.body.appendChild(bubble);
  }
  window.addEventListener('message', function (event) {
    if (event.origin !== base || !frame || event.source !== frame.contentWindow || !event.data) return;
    if (event.data.type === 'lrn-close') toggle(false);
    if (event.data.type === 'lrn-token-expired') {
      window.dispatchEvent(new CustomEvent('learnrithm:token-expired'));
    }
  });
  window.Learnrithm = {
    __loaded: true,
    /** Start (or refresh) the widget with a session token from your server. */
    init: function (options) {
      options = options || {};
      if (options.token) cfg.token = options.token;
      if (options.color) cfg.color = options.color;
      if (options.title) cfg.title = options.title;
      if (document.body) { mount(); push(); } else document.addEventListener('DOMContentLoaded', function () { mount(); push(); });
    },
    open: function () { toggle(true); },
    close: function () { toggle(false); },
    /** Remove the widget from the page (for example when your user signs out). */
    destroy: function () {
      if (frame) frame.remove();
      if (bubble) bubble.remove();
      frame = bubble = null; ready = false; open = false; cfg.token = '';
    }
  };
  if (cfg.token) window.Learnrithm.init();
})();
`;

export const FRAME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kito, AI tutor</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Syne:wght@400;500;600;700&family=Urbanist:wght@600;700;800&display=swap">
<style>
  :root {
    --primary: #0269e0; --primary-hover: #0254b3; --primary-soft: #e8f2fe;
    --ink: #0a0910; --muted: #6c6b70; --faint: #868593;
    --surface: #faf9f6; --border: #e1e1e2; --radius: 12px;
    color-scheme: only light;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { display: flex; flex-direction: column; font: 14px/1.5 Syne, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: #fff; }
  svg { display: block; }
  header { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border); background: #fff; }
  .avatar { flex: none; border-radius: 50%; background: var(--primary-soft); padding: 4px 4px 1px; }
  header .avatar { width: 40px; height: 40px; }
  header .who { flex: 1; min-width: 0; }
  header strong { display: block; font: 700 16px/1.2 Urbanist, system-ui, sans-serif; letter-spacing: -.01em; }
  header small { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
  header small::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: #198754; }
  .icon-btn { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: 8px; background: none; color: var(--muted); cursor: pointer; transition: background .15s; }
  .icon-btn:hover { background: var(--surface); color: var(--ink); }
  #log { flex: 1; overflow-y: auto; padding: 16px 14px; display: flex; flex-direction: column; gap: 12px; background: var(--surface); }
  #welcome { margin: auto 0; text-align: center; padding: 8px 6px; }
  #welcome .kito { width: 116px; margin: 0 auto 6px; animation: float 3.2s ease-in-out infinite alternate; }
  #welcome h1 { margin: 0; font: 800 20px/1.25 Urbanist, system-ui, sans-serif; letter-spacing: -.01em; }
  #welcome p { margin: 4px 0 14px; color: var(--muted); }
  #chips { display: grid; gap: 8px; }
  .chip { width: 100%; text-align: left; padding: 10px 14px; border: 1px solid var(--border); border-radius: var(--radius); background: #fff; font: inherit; font-weight: 500; color: var(--ink); cursor: pointer; transition: border-color .15s, background .15s; }
  .chip:hover { border-color: rgba(2,105,224,.5); background: var(--primary-soft); }
  .row { display: flex; align-items: flex-end; gap: 8px; animation: rise .22s cubic-bezier(.4,0,.2,1) both; }
  .row.user { justify-content: flex-end; }
  .row .avatar { width: 28px; height: 28px; padding: 3px 3px 1px; }
  .msg { max-width: 85%; padding: 8px 14px; border-radius: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .user .msg { background: var(--primary); color: #fff; border-bottom-right-radius: 4px; }
  .bot .msg { background: #fff; border: 1px solid var(--border); border-bottom-left-radius: 4px; }
  .msg .w { animation: develop .5s ease both; }
  .note { align-self: center; max-width: 90%; padding: 8px 14px; border-radius: var(--radius); background: #fff; border: 1px solid var(--border); color: var(--muted); font-size: 13px; text-align: center; }
  .thinking { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; color: var(--faint); }
  .thinking svg { width: 16px; height: 16px; animation: twinkle 1.4s ease-in-out infinite; }
  .thinking span { background: linear-gradient(90deg, var(--faint) 40%, var(--ink) 50%, var(--faint) 60%) 0 0 / 300% 100%; -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer 1.8s linear infinite; }
  #ad-slot:empty { display: none; }
  form { display: flex; align-items: flex-end; gap: 8px; padding: 10px 12px 6px; border-top: 1px solid var(--border); background: #fff; }
  textarea { flex: 1; resize: none; border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; font: inherit; color: var(--ink); height: 44px; max-height: 110px; background: #fff; }
  textarea::placeholder { color: var(--faint); }
  textarea:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 2px rgba(2,105,224,.25); }
  button:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
  #send { flex: none; display: grid; place-items: center; width: 44px; height: 44px; border: 0; border-radius: var(--radius); background: var(--primary); color: #fff; cursor: pointer; transition: background .15s, transform .15s cubic-bezier(.34,1.56,.64,1); }
  #send:hover:not(:disabled) { background: var(--primary-hover); }
  #send:active:not(:disabled) { transform: scale(.94); }
  #send:disabled { opacity: .45; cursor: default; }
  footer { text-align: center; font-size: 11px; color: var(--faint); padding: 2px 0 8px; background: #fff; }
  footer b { color: var(--muted); font-weight: 600; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @keyframes rise { from { opacity: 0; transform: translateY(6px); } }
  @keyframes develop { from { opacity: 0; filter: blur(4px); } }
  @keyframes shimmer { from { background-position: 100% 0; } to { background-position: 0 0; } }
  @keyframes twinkle { 50% { transform: scale(.8) rotate(20deg); opacity: .6; } }
  @keyframes float { to { transform: translateY(-5px); } }
  @media (prefers-reduced-motion: reduce) { *, *::before { animation: none !important; transition: none !important; } .thinking span { color: var(--faint); background: none; } }
</style>
</head>
<body>
<header>
  <div class="avatar">${kitoSvg('head')}</div>
  <div class="who"><strong id="title">Kito</strong><small>AI tutor</small></div>
  <button id="close" class="icon-btn" type="button" aria-label="Close chat"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
</header>
<div id="log" role="log" aria-live="polite">
  <div id="welcome">
    <div class="kito">${kitoSvg('full')}</div>
    <h1>Hi, I'm Kito</h1>
    <p>Your study buddy. Ask me anything you're learning.</p>
    <div id="chips">
      <button class="chip" type="button">Explain this topic simply</button>
      <button class="chip" type="button">Quiz me on what I'm studying</button>
      <button class="chip" type="button">Give me a worked example</button>
    </div>
  </div>
</div>
<div id="ad-slot"></div>
<form id="form">
  <label class="sr" for="input">Your question</label>
  <textarea id="input" placeholder="Ask Kito anything…" maxlength="4000" required></textarea>
  <button id="send" type="submit" aria-label="Send"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg></button>
</form>
<footer>Powered by <b>Learnrithm AI</b></footer>
<template id="tpl-avatar"><div class="avatar">${kitoSvg('head')}</div></template>
<template id="tpl-thinking"><span class="thinking"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 5Q12 12 19 13Q12 14 11 21Q10 14 3 13Q10 12 11 5Z"/><path d="M18 2Q18.4 4.6 21 5Q18.4 5.4 18 8Q17.6 5.4 15 5Q17.6 4.6 18 2Z"/></svg><span>Thinking</span></span></template>
<script src="/developers/widget/frame.js"></script>
</body>
</html>`;

export const FRAME_JS = String.raw`(function () {
  var token = '';
  var history = [];
  var busy = false;
  var log = document.getElementById('log');
  var form = document.getElementById('form');
  var input = document.getElementById('input');
  var send = document.getElementById('send');
  var welcome = document.getElementById('welcome');
  var parentOrigin = '*';

  function clone(id) { return document.getElementById(id).content.firstElementChild.cloneNode(true); }
  function scroll() { log.scrollTop = log.scrollHeight; }
  function addRow(kind, text) {
    if (welcome) { welcome.remove(); welcome = null; }
    var row = document.createElement('div');
    row.className = 'row ' + kind;
    if (kind === 'bot') row.appendChild(clone('tpl-avatar'));
    var bubble = document.createElement('div');
    bubble.className = 'msg';
    if (text) bubble.textContent = text;
    row.appendChild(bubble);
    log.appendChild(row);
    scroll();
    return { row: row, bubble: bubble };
  }
  function toNote(item, text) {
    var note = document.createElement('div');
    note.className = 'note';
    note.textContent = text;
    item.row.replaceWith(note);
    scroll();
  }
  /* Streamed text arrives in pieces; each piece fades in (text nodes only, never HTML). */
  function append(bubble, text) {
    var piece = document.createElement('span');
    piece.className = 'w';
    piece.textContent = text;
    bubble.appendChild(piece);
    scroll();
  }
  function setBusy(value) { busy = value; send.disabled = value || !token; }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || !event.data || event.data.type !== 'lrn-init') return;
    parentOrigin = event.origin;
    if (typeof event.data.token === 'string') token = event.data.token;
    if (typeof event.data.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(event.data.color)) {
      document.documentElement.style.setProperty('--primary', event.data.color);
      document.documentElement.style.setProperty('--primary-hover', event.data.color);
    }
    if (typeof event.data.title === 'string' && event.data.title) document.getElementById('title').textContent = event.data.title.slice(0, 40);
    setBusy(false);
  });
  document.getElementById('close').addEventListener('click', function () {
    window.parent.postMessage({ type: 'lrn-close' }, parentOrigin);
  });
  document.getElementById('chips').addEventListener('click', function (event) {
    var chip = event.target.closest('.chip');
    if (!chip) return;
    input.value = chip.textContent;
    form.requestSubmit();
  });
  input.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); }
  });

  var FRIENDLY = {
    end_user_daily_limit: "You've reached today's limit. Come back tomorrow!",
    daily_limit: 'Kito is resting for today. Please come back tomorrow.',
    service_daily_limit: 'Kito is resting for today. Please come back tomorrow.',
    insufficient_credits: 'Kito is unavailable right now.',
    rate_limited: 'Slow down a little, then try again.'
  };
  function problem(code, fallback) {
    if (code === 'invalid_api_key') {
      window.parent.postMessage({ type: 'lrn-token-expired' }, parentOrigin);
      return 'This chat session has ended. Refresh the page to continue.';
    }
    return FRIENDLY[code] || fallback || 'Something went wrong. Please try again.';
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    var text = input.value.trim();
    if (!text || busy || !token) return;
    input.value = '';
    addRow('user', text);
    history.push({ role: 'user', content: text });
    var item = addRow('bot', '');
    item.bubble.appendChild(clone('tpl-thinking'));
    var answer = '';
    var failed = false;
    setBusy(true);
    try {
      var res = await fetch('/developers/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ messages: history.slice(-12), stream: true })
      });
      if (!res.ok || !res.body) {
        var err = {};
        try { err = (await res.json()).error || {}; } catch (e) {}
        failed = true;
        toNote(item, problem(err.code, err.message));
        return;
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (var i = 0; i < parts.length; i++) {
          if (parts[i].indexOf('data: ') !== 0) continue;
          var ev = JSON.parse(parts[i].slice(6));
          if (ev.type === 'delta') {
            if (!answer) item.bubble.textContent = '';
            answer += ev.text;
            append(item.bubble, ev.text);
          }
          if (ev.type === 'error' && !answer) { failed = true; toNote(item, problem(ev.code, ev.message)); }
        }
      }
      if (!answer && !failed) { failed = true; toNote(item, problem()); }
    } catch (e) {
      if (!answer && !failed) { failed = true; toNote(item, problem()); }
    } finally {
      if (answer) history.push({ role: 'assistant', content: answer }); else history.pop();
      setBusy(false);
      input.focus();
    }
  });
  setBusy(false);
})();
`;

export const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BrightPath Academy (demo partner site)</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: #0f172a; background: #f8fafc; }
  nav { display: flex; gap: 24px; align-items: center; padding: 16px 32px; background: #fff; border-bottom: 1px solid #e2e8f0; }
  nav b { color: #7c3aed; font-size: 18px; margin-right: auto; }
  main { max-width: 760px; margin: 40px auto; padding: 0 24px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; margin: 18px 0; }
  input { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #cbd5e1; border-radius: 8px; font: 13px ui-monospace, monospace; }
  button.go { margin-top: 10px; padding: 9px 16px; border: 0; border-radius: 8px; background: #7c3aed; color: #fff; font: inherit; cursor: pointer; }
  small { color: #64748b; }
</style>
</head>
<body>
<nav><b>BrightPath Academy</b><span>Courses</span><span>Practice</span><span>My progress</span></nav>
<main>
  <h1>Lesson 4: Photosynthesis</h1>
  <p>Plants turn light, water and carbon dioxide into glucose and oxygen. Stuck on something? Ask Kito in the corner.</p>
  <div class="card">
    <strong>Demo setup</strong>
    <p><small>This page pretends to be a partner's site. Paste a session token (from <code>POST /developers/v1/sessions</code>) to start the widget. A real partner's server would put the token in the page for the signed-in student.</small></p>
    <input id="token" placeholder="lrn_sess_…" aria-label="Session token">
    <button id="start" class="go" type="button">Start widget</button>
  </div>
</main>
<script src="/developers/widget.js"></script>
<script>
  var field = document.getElementById('token');
  function start() { if (field.value.trim()) { Learnrithm.init({ token: field.value.trim() }); Learnrithm.open(); } }
  document.getElementById('start').addEventListener('click', start);
  if (location.hash.indexOf('#token=') === 0) { field.value = decodeURIComponent(location.hash.slice(7)); start(); }
</script>
</body>
</html>`;
