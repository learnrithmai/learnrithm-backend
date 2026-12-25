/* Learnrithm AI for Developers: dashboard. Plain JS, no build step.
 * Everything on screen is built with textContent; API text never becomes HTML.
 * The session token lives in sessionStorage (cleared when the tab closes) and
 * is sent as a bearer header; this site sets no cookies. */
(function () {
  'use strict';
  var API = window.LRN_API + '/developers/dashboard';
  var TOKEN_KEY = 'lrn_dash_token';
  var root = document.getElementById('app');
  var state = { token: sessionStorage.getItem(TOKEN_KEY) || '', me: null, page: 'overview', newKey: null };

  // ── Helpers ──────────────────────────────────────────────────────────────
  function h(tag, props) {
    var el = document.createElement(tag);
    for (var key in props || {}) {
      var value = props[key];
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.slice(0, 2) === 'on') el.addEventListener(key.slice(2), value);
      else if (key in el && key !== 'list' && key !== 'form') el[key] = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === undefined || child === null || child === false) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
      else el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return el;
  }
  var ICONS = {
    overview: 'M4 13h6V4H4v9zm0 7h6v-5H4v5zm10 0h6v-9h-6v9zm0-16v5h6V4h-6z',
    keys: 'M15 7a4 4 0 1 0-3.9 5H13l1.5 1.5L16 12l1.5 1.5L19 12l2-2-2-2h-4z',
    logs: 'M5 6h14M5 12h14M5 18h9',
    users: 'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM21 19v-1a4 4 0 0 0-3-3.9M15.5 3.2a3.5 3.5 0 0 1 0 6.6',
    billing: 'M3 7h18v10H3zM3 11h18M7 15h3',
    widget: 'M4 5h16v11H9l-5 4V5z',
    start: 'M8 5l8 7-8 7V5z',
    out: 'M15 12H4m0 0l4-4m-4 4l4 4M12 5h7v14h-7'
  };
  function icon(name) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '18'); svg.setAttribute('height', '18');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.appendChild(path);
    return svg;
  }
  var nf = new Intl.NumberFormat('en-US');
  function num(n) { return nf.format(n || 0); }
  function compact(n) { return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n || 0); }
  function usd(n, digits) {
    var d = digits === undefined ? ((n || 0) > 0 && (n || 0) < 1 ? 4 : 2) : digits;
    return '$' + (n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function when(isoText) {
    if (!isoText) return 'never';
    return new Date(isoText).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function day(isoDay) { return new Date(isoDay + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }); }
  var toastTimer;
  function toast(text) {
    var el = document.getElementById('toast');
    el.textContent = text; el.className = 'show';
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.className = ''; }, 2400);
  }
  function copy(text, label) {
    navigator.clipboard.writeText(text).then(function () { toast((label || 'Copied') + ' to clipboard'); }, function () { toast('Could not copy. Select and copy it by hand.'); });
  }
  async function api(path, options) {
    options = options || {};
    var res;
    try {
      res = await fetch(API + path, {
        method: options.method || 'GET',
        headers: Object.assign({}, state.token ? { Authorization: 'Bearer ' + state.token } : {}, options.body ? { 'Content-Type': 'application/json' } : {}),
        body: options.body ? JSON.stringify(options.body) : undefined
      });
    } catch (e) {
      throw new Error('Could not reach Learnrithm. Check your connection and try again.');
    }
    var data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) {
      if (res.status === 401 && state.token && path !== '/login') { signOut(true); throw new Error('Please sign in again.'); }
      var err = new Error((data.error && data.error.message) || 'Something went wrong. Please try again.');
      err.code = data.error && data.error.code;
      throw err;
    }
    return data;
  }
  function setToken(token) { state.token = token; if (token) sessionStorage.setItem(TOKEN_KEY, token); else sessionStorage.removeItem(TOKEN_KEY); }
  function signOut(silent) {
    if (!silent && state.token) api('/logout', { method: 'POST', body: {} }).catch(function () {});
    if (window.Learnrithm) window.Learnrithm.destroy();
    setToken(''); state.me = null; state.newKey = null; renderAuth('login');
  }
  function field(label, input, hint) { input.id = input.id || 'f_' + Math.random().toString(36).slice(2, 8); return h('div', { class: 'field' }, h('label', { htmlFor: input.id, text: label }), input, hint ? h('small', { text: hint }) : null); }
  function codeBlock(text, label) {
    return h('div', { class: 'copy-row' }, h('pre', { class: 'code', text: text }), h('button', { class: 'btn ghost small', type: 'button', text: 'Copy', onclick: function () { copy(text, label); } }));
  }
  function emptyState(title, text) { return h('div', { class: 'empty' }, h('img', { src: '/kito.svg', alt: '' }), h('b', { text: title }), h('span', { text: text })); }
  function loading() { return h('p', { class: 'muted', text: 'Loading…' }); }
  function failed(err) { return h('div', { class: 'error', text: err.message }); }

  // ── Sign in / sign up ────────────────────────────────────────────────────
  function renderAuth(mode) {
    var signup = mode === 'signup';
    var error = h('div', { class: 'error', hidden: true });
    var name = h('input', { class: 'input', autocomplete: 'name', required: true, maxLength: 120 });
    var company = h('input', { class: 'input', autocomplete: 'organization', required: true, maxLength: 120 });
    var email = h('input', { class: 'input', type: 'email', autocomplete: 'email', required: true });
    var password = h('input', { class: 'input', type: 'password', autocomplete: signup ? 'new-password' : 'current-password', required: true, minLength: signup ? 10 : 1 });
    var country = h('input', { class: 'input', maxLength: 2, placeholder: 'US', autocomplete: 'country' });
    var submit = h('button', { class: 'btn block', type: 'submit', text: signup ? 'Create account' : 'Sign in' });
    var form = h('form', {
      onsubmit: async function (event) {
        event.preventDefault();
        error.hidden = true; submit.disabled = true;
        try {
          var body = signup
            ? { name: name.value, company: company.value, email: email.value, password: password.value }
            : { email: email.value, password: password.value };
          if (signup && country.value.trim()) body.country = country.value.trim();
          var out = await api(signup ? '/signup' : '/login', { method: 'POST', body: body });
          setToken(out.token);
          await boot();
        } catch (e) { error.textContent = e.message; error.hidden = false; submit.disabled = false; }
      }
    },
      error,
      signup ? field('Your name', name) : null,
      signup ? field('Company or app name', company) : null,
      field('Work email', email),
      field('Password', password, signup ? 'At least 10 characters. A short sentence works well.' : null),
      signup ? field('Country code (optional)', country, 'Two letters, e.g. NG, US, GB. It decides how you pay.') : null,
      submit);
    root.replaceChildren(h('div', { class: 'auth' },
      h('div', { class: 'auth-side' },
        h('img', { src: '/kito.svg', alt: 'Kito, the Learnrithm fox' }),
        h('h1', { text: 'Put an AI tutor in your app in three lines.' }),
        h('p', { text: 'Kito explains, quizzes and encourages your students. You get the API, a drop-in chat widget, and every number: tokens, cost, logs and usage per student.' }),
        h('pre', { text: "import Learnrithm from 'learnrithmai';\nconst kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);\nconst { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });" })),
      h('div', { class: 'auth-main' },
        h('div', { class: 'auth-card' },
          h('h2', { text: signup ? 'Create your developer account' : 'Welcome back' }),
          h('p', { class: 'sub', text: signup ? 'Free to start. Pay only for what your students use.' : 'Sign in to Learnrithm AI for Developers.' }),
          form,
          h('p', { class: 'switch' }, signup ? 'Already have an account? ' : 'New here? ',
            h('button', { class: 'link', type: 'button', text: signup ? 'Sign in' : 'Create an account', onclick: function () { renderAuth(signup ? 'login' : 'signup'); } }))))));
    (signup ? name : email).focus();
  }

  // ── Shell ────────────────────────────────────────────────────────────────
  var PAGES = [
    ['overview', 'Overview'], ['keys', 'API keys'], ['logs', 'Logs'], ['users', 'Students'],
    ['billing', 'Billing'], ['widget', 'Widget'], ['start', 'Quickstart']
  ];
  var views = {};
  function go(page) { state.page = page; history.replaceState(null, '', '#' + page); renderShell(); }
  function renderShell() {
    var main = h('main', { class: 'main' });
    root.replaceChildren(h('div', { class: 'shell' },
      h('nav', { class: 'side', 'aria-label': 'Main' },
        h('div', { class: 'brand' }, h('img', { src: '/kito-head.svg', alt: '' }), h('div', {}, h('b', { text: 'Learnrithm' }), h('span', { text: 'for Developers' }))),
        PAGES.map(function (p) {
          return h('button', { class: 'nav', type: 'button', 'aria-current': state.page === p[0] ? 'page' : null, onclick: function () { go(p[0]); } }, icon(p[0]), p[1]);
        }),
        h('div', { class: 'spacer' }),
        h('div', { class: 'who' }, h('b', { text: state.me.partner.name }), h('span', { class: 'muted', text: state.me.account.email })),
        h('button', { class: 'nav', type: 'button', onclick: function () { signOut(false); } }, icon('out'), 'Sign out')),
      main));
    views[state.page](main);
  }
  function header(title, sub, action) { return h('div', { class: 'head' }, h('div', { class: 'grow' }, h('h1', { text: title }), sub ? h('p', { text: sub }) : null), action || null); }

  // ── Overview ─────────────────────────────────────────────────────────────
  function tile(label, value, hint, extra) { return h('div', { class: 'tile' }, h('div', { class: 'label', text: label }), h('div', { class: 'value', text: value }), hint ? h('div', { class: 'hint', text: hint }) : null, extra || null); }
  function chart(daily, days) {
    // Fill missing days with zero so the time axis is honest.
    var byDay = {}; daily.forEach(function (d) { byDay[d.day] = d; });
    var series = [];
    for (var i = days - 1; i >= 0; i--) {
      var key = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      series.push(byDay[key] || { day: key, messages: 0, total_tokens: 0, cost_usd: 0 });
    }
    var max = Math.max.apply(null, series.map(function (d) { return d.messages; }).concat([1]));
    var tip = h('div', { class: 'tip', hidden: true });
    var wrap = h('div', { class: 'chart' }, tip);
    var plot = h('div', { class: 'plot', role: 'img', 'aria-label': 'Messages per day for the last ' + days + ' days. Peak ' + num(max) + '.' });
    series.forEach(function (d) {
      var fill = h('i');
      fill.style.height = d.messages ? Math.max(2, (d.messages / max) * 100) + '%' : '1px';
      var bar = h('button', { class: 'bar', type: 'button', 'aria-label': day(d.day) + ': ' + num(d.messages) + ' messages' }, fill);
      function show() {
        tip.replaceChildren(h('b', { text: num(d.messages) + ' messages' }), document.createTextNode(day(d.day) + ' · ' + compact(d.total_tokens) + ' tokens · ' + usd(d.cost_usd)));
        tip.hidden = false;
        var left = bar.offsetLeft + bar.offsetWidth / 2;
        var half = tip.offsetWidth / 2;
        tip.style.left = Math.min(Math.max(left, half), wrap.offsetWidth - half) + 'px';
      }
      bar.addEventListener('mouseenter', show); bar.addEventListener('focus', show);
      bar.addEventListener('mouseleave', function () { tip.hidden = true; }); bar.addEventListener('blur', function () { tip.hidden = true; });
      plot.appendChild(bar);
    });
    wrap.appendChild(plot);
    wrap.appendChild(h('div', { class: 'axis' }, h('span', { text: day(series[0].day) }), h('span', { text: 'Peak: ' + num(max) + ' / day' }), h('span', { text: 'Today' })));
    var rows = series.filter(function (d) { return d.messages; }).reverse();
    wrap.appendChild(h('details', {}, h('summary', { text: 'View as table' }),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', { text: 'Day' }), h('th', { class: 'num', text: 'Messages' }), h('th', { class: 'num', text: 'Tokens' }), h('th', { class: 'num', text: 'Cost' }))),
        h('tbody', {}, rows.length ? rows.map(function (d) {
          return h('tr', {}, h('td', { text: day(d.day) }), h('td', { class: 'num', text: num(d.messages) }), h('td', { class: 'num', text: num(d.total_tokens) }), h('td', { class: 'num', text: usd(d.cost_usd) }));
        }) : h('tr', {}, h('td', { colSpan: 4, class: 'muted', text: 'No usage yet.' })))))));
    return wrap;
  }
  views.overview = async function (main) {
    main.append(header('Overview', 'Last 30 days for ' + state.me.partner.name + '.'), loading());
    try {
      var out = await Promise.all([api('/usage?days=30'), api('/balance')]);
      var usage = out[0], balance = out[1], p = state.me.partner;
      var capPct = p.daily_message_cap ? Math.min(100, (usage.today.messages / p.daily_message_cap) * 100) : 0;
      var meter = h('div', { class: 'meter' }, h('i'));
      meter.firstChild.style.width = capPct + '%';
      main.replaceChildren(
        header('Overview', 'Last 30 days for ' + p.name + '.', h('button', { class: 'btn', type: 'button', text: 'Add credits', onclick: function () { go('billing'); } })),
        h('div', { class: 'tiles' },
          tile('Credit balance', usd(balance.balance_usd, 2), balance.billing_mode === 'free' ? 'Free plan: usage is not charged' : 'Used as your students chat'),
          tile('Messages', num(usage.total.messages), 'in the last 30 days'),
          tile('Tokens', compact(usage.total.total_tokens), num(usage.total.prompt_tokens) + ' in · ' + num(usage.total.completion_tokens) + ' out'),
          tile('Today', num(usage.today.messages), 'of ' + num(p.daily_message_cap) + ' daily limit', meter)),
        h('div', { class: 'card' }, h('h2', { text: 'Messages per day' }), h('p', { text: 'Cost for the period: ' + usd(usage.total.cost_usd) + '.' }),
          usage.total.messages ? chart(usage.daily, 30) : emptyState('No messages yet', 'Create an API key and send your first question. The Quickstart shows how.')));
    } catch (e) { main.replaceChildren(header('Overview'), failed(e)); }
  };

  // ── API keys ─────────────────────────────────────────────────────────────
  function modal(title, body) {
    var back = h('div', { class: 'modal-back', onclick: function (e) { if (e.target === back) back.remove(); } }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, h('h2', { text: title }), body));
    document.body.appendChild(back);
    return back;
  }
  views.keys = async function (main) {
    function openCreate() {
      var name = h('input', { class: 'input', value: 'Production server', maxLength: 80, required: true });
      var expiry = h('select', { class: 'input' },
        [['', 'Never expires'], ['30', 'In 30 days'], ['90', 'In 90 days'], ['180', 'In 6 months'], ['365', 'In 1 year']].map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
      expiry.value = '90';
      var error = h('div', { class: 'error', hidden: true });
      var submit = h('button', { class: 'btn', type: 'submit', text: 'Create key' });
      var dialog = modal('Create an API key', h('form', {
        onsubmit: async function (event) {
          event.preventDefault(); submit.disabled = true; error.hidden = true;
          try {
            var body = { name: name.value };
            if (expiry.value) body.expires_in_days = Number(expiry.value);
            state.newKey = await api('/keys', { method: 'POST', body: body });
            dialog.remove(); renderShell();
          } catch (e) { error.textContent = e.message; error.hidden = false; submit.disabled = false; }
        }
      }, error, field('Name', name, 'So you can tell your keys apart.'), field('Auto-expiry', expiry, 'An expired key stops working on its own. Shorter is safer.'),
        h('div', { class: 'row end' }, h('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: function () { dialog.remove(); } }), submit)));
      name.focus(); name.select();
    }
    var head = header('API keys', 'Use a key on your server only. Never put one in a web page or mobile app.', h('button', { class: 'btn', type: 'button', text: 'Create key', onclick: openCreate }));
    main.append(head, loading());
    try {
      var keys = (await api('/keys')).keys;
      var parts = [head];
      if (state.newKey) {
        var fresh = state.newKey;
        parts.push(h('div', { class: 'secret' }, h('b', { text: 'Copy your new key now. For your security it will not be shown again.' }), h('code', { text: fresh.key }),
          h('div', { class: 'row' }, h('button', { class: 'btn small', type: 'button', text: 'Copy key', onclick: function () { copy(fresh.key, 'API key'); } }),
            h('button', { class: 'btn ghost small', type: 'button', text: "I've saved it", onclick: function () { state.newKey = null; renderShell(); } }))));
      }
      parts.push(h('div', { class: 'card' }, keys.length ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, ['Name', 'Key', 'Status', 'Created', 'Expires', 'Last used', ''].map(function (t) { return h('th', { text: t }); }))),
        h('tbody', {}, keys.map(function (k) {
          return h('tr', {}, h('td', { text: k.name }), h('td', { class: 'mono', text: k.key }),
            h('td', {}, h('span', { class: 'pill ' + (k.status === 'active' ? 'good' : k.status === 'expired' ? 'warn' : 'bad'), text: k.status })),
            h('td', { text: when(k.created_at) }), h('td', { text: k.expires_at ? when(k.expires_at) : 'Never' }), h('td', { text: when(k.last_used_at) }),
            h('td', { class: 'right' }, k.status === 'active' ? h('button', {
              class: 'btn danger small', type: 'button', text: 'Revoke', onclick: async function () {
                if (!confirm('Revoke "' + k.name + '"? Apps using this key will stop working straight away.')) return;
                try { await api('/keys/' + encodeURIComponent(k.id), { method: 'DELETE' }); toast('Key revoked'); renderShell(); } catch (e) { toast(e.message); }
              }
            }) : null));
        })))) : emptyState('No keys yet', 'Create a key to start calling the API.')));
      main.replaceChildren.apply(main, parts);
    } catch (e) { main.replaceChildren(head, failed(e)); }
  };

  // ── Logs ─────────────────────────────────────────────────────────────────
  views.logs = async function (main, userId) {
    var head = header('Logs', userId ? 'Requests from student ' + userId + '.' : 'Every request from your app, newest first. Kept for 30 days.',
      userId ? h('button', { class: 'btn ghost', type: 'button', text: 'All logs', onclick: function () { go('logs'); } }) : null);
    var body = h('tbody');
    var more = h('button', { class: 'btn ghost', type: 'button', text: 'Load more', hidden: true });
    var card = h('div', { class: 'card' }, loading());
    main.replaceChildren(head, card);
    var before = null, any = false;
    async function load() {
      more.disabled = true;
      try {
        var q = '/logs?limit=50' + (before ? '&before=' + encodeURIComponent(before) : '') + (userId ? '&user=' + encodeURIComponent(userId) : '');
        var out = await api(q);
        if (!any && !out.logs.length) { card.replaceChildren(emptyState('No requests yet', 'They appear here the moment your app calls the API.')); return; }
        if (!any) {
          any = true;
          card.replaceChildren(h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { text: 'Time' }), h('th', { text: 'Student' }), h('th', { text: 'Question' }), h('th', { text: 'Source' }), h('th', { class: 'num', text: 'Tokens' }), h('th', { class: 'num', text: 'Cost' }), h('th', { class: 'num', text: 'Speed' }), h('th', { text: 'Status' }))), body)),
            h('div', { class: 'row end' }, more));
        }
        out.logs.forEach(function (l) {
          var detail = h('tr', { class: 'detail', hidden: true }, h('td', { colSpan: 8 },
            h('b', { text: 'Question' }), h('div', { text: l.input === null ? 'Message text is not stored for your account.' : l.input }),
            h('b', { text: 'Answer' }), h('div', { text: l.output === null ? 'Message text is not stored for your account.' : (l.output || (l.error ? 'Failed: ' + l.error : '(empty)')) }),
            h('span', { class: 'muted mono', text: l.id + ' · ' + num(l.prompt_tokens) + ' in / ' + num(l.completion_tokens) + ' out · ' + l.model })));
          body.append(h('tr', { class: 'click', tabIndex: 0, onclick: function () { detail.hidden = !detail.hidden; }, onkeydown: function (e) { if (e.key === 'Enter') detail.hidden = !detail.hidden; } },
            h('td', { text: when(l.at) }), h('td', { class: 'mono', text: l.user_id }), h('td', {}, h('div', { class: 'log-text', text: l.input || '—' })),
            h('td', { text: l.source }), h('td', { class: 'num', text: num(l.total_tokens) }), h('td', { class: 'num', text: usd(l.cost_usd, 5) }), h('td', { class: 'num', text: (l.latency_ms / 1000).toFixed(1) + 's' }),
            h('td', {}, h('span', { class: 'pill ' + (l.status === 'ok' ? 'good' : 'bad'), text: l.status === 'ok' ? 'OK' : 'Failed' }))), detail);
        });
        before = out.next_before; more.hidden = !before; more.disabled = false;
      } catch (e) { card.prepend(failed(e)); }
    }
    more.addEventListener('click', load);
    load();
  };

  // ── Students ─────────────────────────────────────────────────────────────
  views.users = async function (main) {
    var sort = h('select', { class: 'input', 'aria-label': 'Sort by' }, [['recent', 'Most recent'], ['cost', 'Highest cost'], ['messages', 'Most messages']].map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
    sort.style.width = 'auto';
    var card = h('div', { class: 'card' }, loading());
    main.replaceChildren(header('Students', 'The people using Kito in your app, with what each one costs.', sort), card);
    async function load() {
      try {
        var users = (await api('/users?limit=100&sort=' + sort.value)).users;
        card.replaceChildren(users.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', { text: 'Student' }), h('th', { text: 'Email' }), h('th', { class: 'num', text: 'Messages' }), h('th', { class: 'num', text: 'Tokens' }), h('th', { class: 'num', text: 'Cost' }), h('th', { text: 'Last active' }))),
          h('tbody', {}, users.map(function (u) {
            return h('tr', { class: 'click', tabIndex: 0, title: 'See this student\'s requests', onclick: function () { state.page = 'logs'; renderShellWithUser(u.id); } },
              h('td', {}, h('b', { text: u.name || u.id }), u.name ? h('div', { class: 'muted mono', text: u.id }) : null),
              h('td', { text: u.email || '—' }), h('td', { class: 'num', text: num(u.messages) }), h('td', { class: 'num', text: num(u.total_tokens) }), h('td', { class: 'num', text: usd(u.cost_usd) }), h('td', { text: when(u.last_seen_at) }));
          })))) : emptyState('No students yet', 'Each "user" you send with a chat request shows up here.'));
      } catch (e) { card.replaceChildren(failed(e)); }
    }
    sort.addEventListener('change', load);
    load();
  };
  function renderShellWithUser(userId) { renderShell(); views.logs(document.querySelector('.main'), userId); }

  // ── Billing ──────────────────────────────────────────────────────────────
  views.billing = async function (main) {
    main.append(header('Billing', 'Credits are in US dollars and are used as your students chat.'), loading());
    try {
      var balance = await api('/balance');
      var amount = h('input', { class: 'input', type: 'number', min: 5, max: 5000, step: 1, value: 20, 'aria-label': 'Amount in US dollars' });
      amount.style.width = '140px';
      var presets = [10, 20, 50, 100].map(function (v) {
        return h('button', { class: 'btn ghost small', type: 'button', text: '$' + v, 'aria-pressed': v === 20 ? 'true' : 'false', onclick: function () { amount.value = v; sync(); } });
      });
      function sync() { presets.forEach(function (b) { b.setAttribute('aria-pressed', b.textContent === '$' + amount.value ? 'true' : 'false'); }); }
      amount.addEventListener('input', sync);
      var error = h('div', { class: 'error', hidden: true });
      var pay = h('button', {
        class: 'btn', type: 'button', text: 'Continue to payment', onclick: async function () {
          error.hidden = true; pay.disabled = true;
          try {
            var out = await api('/billing/checkout', { method: 'POST', body: { amount_usd: Number(amount.value) } });
            location.assign(out.checkout_url);
          } catch (e) { error.textContent = e.message; error.hidden = false; pay.disabled = false; }
        }
      });
      var provider = balance.funding_provider === 'paystack' ? 'Paystack (cards, bank transfer, mobile money)' : 'Polar (international cards)';
      main.replaceChildren(header('Billing', 'Credits are in US dollars and are used as your students chat.'),
        h('div', { class: 'tiles' }, tile('Credit balance', usd(balance.balance_usd, 2), balance.billing_mode === 'free' ? 'Free plan: usage is not charged' : 'Requests stop when this reaches $0')),
        h('div', { class: 'card' }, h('h2', { text: 'Add credits' }), h('p', { text: 'You will pay securely with ' + provider + '. Minimum $5.' }), error,
          h('div', { class: 'amounts' }, presets), h('div', { class: 'row' }, h('span', { text: '$' }), amount, pay)),
        h('div', { class: 'card' }, h('h2', { text: 'Payments' }), h('p', { text: 'Your top-ups and credits.' }),
          balance.transactions.length ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { text: 'Date' }), h('th', { text: 'Type' }), h('th', { text: 'Paid with' }), h('th', { class: 'num', text: 'Amount' }))),
            h('tbody', {}, balance.transactions.map(function (t) {
              return h('tr', {}, h('td', { text: when(t.at) }), h('td', { text: t.type === 'topup' ? 'Top-up' : (t.note || 'Credit') }), h('td', { text: t.provider === 'admin' ? 'Learnrithm' : t.provider }), h('td', { class: 'num', text: usd(t.amount_usd, 2) }));
            })))) : h('p', { class: 'muted', text: 'No payments yet.' })));
    } catch (e) { main.replaceChildren(header('Billing'), failed(e)); }
  };

  // ── Widget ───────────────────────────────────────────────────────────────
  views.widget = function (main) {
    var p = state.me.partner;
    var origins = h('textarea', { class: 'input', rows: 3, placeholder: 'https://yourapp.com', value: p.allowed_origins.join('\n') });
    var logContent = h('input', { type: 'checkbox', checked: p.log_content });
    var error = h('div', { class: 'error', hidden: true });
    var save = h('button', {
      class: 'btn', type: 'button', text: 'Save', onclick: async function () {
        error.hidden = true; save.disabled = true;
        try {
          var list = origins.value.split(/[\s,]+/).filter(Boolean);
          state.me.partner = await api('/settings', { method: 'PATCH', body: { allowedOrigins: list, logContent: logContent.checked } });
          toast('Saved'); origins.value = state.me.partner.allowed_origins.join('\n');
        } catch (e) { error.textContent = e.message; error.hidden = false; }
        save.disabled = false;
      }
    });
    var preview = h('button', {
      class: 'btn ghost', type: 'button', text: 'Preview the widget here', onclick: async function () {
        preview.disabled = true;
        try {
          var session = await api('/widget-session', { method: 'POST', body: {} });
          if (window.Learnrithm) { window.Learnrithm.init({ token: session.token }); window.Learnrithm.open(); }
          else {
            var s = document.createElement('script');
            s.src = window.LRN_API + '/developers/widget.js';
            s.setAttribute('data-token', session.token);
            s.onload = function () { window.Learnrithm.open(); };
            document.body.appendChild(s);
          }
        } catch (e) { toast(e.message); }
        preview.disabled = false;
      }
    });
    main.replaceChildren(header('Widget', 'A ready-made Kito chat for your site. No UI work.', preview),
      h('div', { class: 'card' }, h('h2', { text: 'Add it to your site' }), h('p', { text: 'Make a one-hour token on your server for the signed-in student, then put it in the page.' }),
        h('div', { class: 'steps' },
          h('div', {}, h('h3', { text: 'On your server' }), codeBlock("const { token } = await kito.createSession({ id: 'student_42', name: 'Ada' });", 'Code')),
          h('div', {}, h('h3', { text: 'In your page' }), codeBlock('<script src="' + window.LRN_API + '/developers/widget.js" data-token="TOKEN"></script>', 'Snippet')))),
      h('div', { class: 'card' }, h('h2', { text: 'Settings' }), h('p', { text: 'The widget only opens on the sites you list here.' }), error,
        field('Allowed sites', origins, 'One address per line, e.g. https://yourapp.com'),
        h('div', { class: 'field' }, h('label', {}, logContent, ' Keep question and answer text in my logs'), h('small', { text: 'Turn off to store numbers only (tokens, cost, speed).' })),
        h('div', { class: 'row end' }, save)));
  };

  // ── Quickstart ───────────────────────────────────────────────────────────
  views.start = function (main) {
    main.replaceChildren(header('Quickstart', 'From zero to a tutor reply in about two minutes.'),
      h('div', { class: 'card' }, h('div', { class: 'steps' },
        h('div', {}, h('h3', { text: 'Create an API key' }), h('p', { class: 'muted' }, 'Keep it on your server, in an environment variable called LEARNRITHM_API_KEY. ', h('button', { class: 'link', type: 'button', text: 'Create a key', onclick: function () { go('keys'); } }))),
        h('div', {}, h('h3', { text: 'Install' }), codeBlock('npm i learnrithmai', 'Command')),
        h('div', {}, h('h3', { text: 'Ask Kito' }), codeBlock("import Learnrithm from 'learnrithmai';\nconst kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);\nconst { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });", 'Code')),
        h('div', {}, h('h3', { text: 'Not on Node? Use plain HTTP' }), codeBlock('curl ' + window.LRN_API + '/developers/v1/chat \\\n  -H "Authorization: Bearer $LEARNRITHM_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"message":"What is photosynthesis?","user":"student_42"}\'', 'Command')))),
      h('div', { class: 'card' }, h('h2', { text: 'Good to know' }),
        h('p', { class: 'muted', text: '"user" is any stable id for the student in your app. Send { id, email, name } to see names and emails under Students.' }),
        h('p', { class: 'muted' }, 'Using an AI coding assistant? Point it at ', h('a', { href: window.LRN_API + '/developers/llms.txt', target: '_blank', rel: 'noopener', text: 'the one-page guide' }), '.')));
  };

  // ── Start ────────────────────────────────────────────────────────────────
  async function boot() {
    if (!state.token) return renderAuth('login');
    try {
      state.me = await api('/me');
      var hash = location.hash.slice(1);
      state.page = views[hash] ? hash : 'overview';
      renderShell();
    } catch (e) { if (state.token) { root.replaceChildren(h('div', { class: 'auth-main' }, failed(e))); } }
  }
  boot();
})();
