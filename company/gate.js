/* ============================================================================
   THE QUESTION AT THE DOOR.

   Shared by both boards, loaded between the data file and board.js. It asks one
   question, trades the answer for a session, and hands board.js three things:
   opened() to wait on, read() and save() to use instead of the table.

   Nothing here decides who gets in. The answer, the count of wrong tries and
   the end of a session all live in supabase/workroom.sql; a visitor who edits
   this file only changes what their own screen says. The table itself refuses
   everybody, so skipping this page gets nothing either.

   What the browser keeps, and why each is safe to keep:
     · a session token, good for 12 hours and useless after;
     · a device mark, which opens nothing. It gives this device its own count
       of wrong tries, so a stranger guessing elsewhere cannot lock it out.
   The answer itself is never stored.
   ========================================================================== */

const QUESTION = 'What’s my nickname?';
const ANSWER_MIN = 10;

const GATE = (() => {
  const KEY = 'almari-workroom-door';
  const on = () => !!(SYNC.url && SYNC.key);

  let session = null;       // { token, until }
  let device = null;
  let waiting = null;       // the promise everybody waits on while the door is shut
  let open = null;          // resolves it
  let tick = null;
  let memory = {};          // stands in for storage in private mode

  /* The setup code arrives after the #, which browsers do not send to servers.
     It is taken out of the address bar at once, so it cannot be bookmarked or
     read over a shoulder, and it works once. */
  let setupCode = null;
  const m = /[#&]setup=([0-9a-f]{40})\b/.exec(location.hash);
  if (m) {
    setupCode = m[1];
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* the code still works */ }
  }
  // Pasted into a tab that already shows this page, a link changes only the
  // part after the #, and nothing reloads by itself.
  addEventListener('hashchange', () => { if (/[#&]setup=/.test(location.hash)) location.reload(); });

  function recall() {
    let kept = memory;
    try { kept = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { /* private mode */ }
    device = typeof kept.device === 'string' ? kept.device : null;
    session = kept.token && Date.parse(kept.until) > Date.now() ? { token: kept.token, until: kept.until } : null;
  }
  function keep() {
    memory = { ...(session || {}), ...(device ? { device } : {}) };
    try { localStorage.setItem(KEY, JSON.stringify(memory)); } catch { /* private mode: lasts for this page */ }
  }

  async function call(name, body) {
    const r = await fetch(`${SYNC.url}/rest/v1/rpc/workroom_${name}`, {
      method: 'POST',
      headers: { apikey: SYNC.key, Authorization: `Bearer ${SYNC.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!r.ok) throw new Error(`${name} ${r.status}`);
    return r.json();
  }

  const q = sel => document.querySelector(sel);
  const shut = yes => document.body.setAttribute('data-door', yes ? 'shut' : 'open');

  function letIn(r) {
    session = { token: r.token, until: r.until };
    device = r.device || device;
    keep();
    comeIn();
  }
  function comeIn() {
    setupCode = null;
    const el = q('#door'); if (el) el.remove();
    clearInterval(tick);
    shut(false);
    const go = open; open = null; waiting = null;
    if (go) go();
  }

  const inWords = s => (s < 90 ? `${s} second${s === 1 ? '' : 's'}` : s < 5400 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`);

  /** What went wrong, in words somebody can act on. */
  function why(r) {
    if (r.reason === 'wrong') {
      if (r.wait > 0) return '';
      return r.left > 0 && r.left <= 3 ? `That’s not it. ${r.left === 1 ? 'One try' : `${r.left} tries`} left before a wait.` : 'That’s not it.';
    }
    if (r.reason === 'short') return `Please use at least ${ANSWER_MIN} characters, like three or four random words.`;
    if (r.reason === 'long') return 'That’s too long. Please keep it under 200 characters.';
    if (r.reason === 'busy') return 'Somebody else is answering right now. Please try again in a moment.';
    if (r.reason === 'link') return 'This setup link has already been used or has run out. Please ask for a new one.';
    if (r.reason === 'not_set') return 'No answer has been set yet.';
    if (r.reason === 'locked') return 'Your time here has ended. Please close this and answer the question again.';
    return 'That didn’t work. Please try again.';
  }

  function say(form, text) { form.querySelector('.door-say').textContent = text; }

  /** Shows the wait and holds the button until it is over. */
  function hold(form, seconds) {
    const until = Date.now() + seconds * 1000;
    const btn = form.querySelector('[type=submit]');
    clearInterval(tick);
    const paint = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      btn.disabled = left > 0;
      if (left > 0) say(form, `Too many wrong answers. You can try again in ${inWords(left)}.`);
      else { clearInterval(tick); say(form, 'You can try again now.'); }
    };
    paint();
    tick = setInterval(paint, 1000);
  }

  /* One form, three uses. `send` returns the server's reply. */
  function wireForm(form, send, done) {
    form.querySelectorAll('[data-show]').forEach(b => {
      b.onclick = () => {
        const field = form.querySelector('#' + b.dataset.show);
        const showing = field.type === 'text';
        field.type = showing ? 'password' : 'text';
        b.textContent = showing ? 'Show' : 'Hide';
        b.setAttribute('aria-pressed', String(!showing));
      };
    });
    form.onsubmit = async e => {
      e.preventDefault();
      const btn = form.querySelector('[type=submit]');
      if (btn.disabled) return;
      // An empty answer would only use up a try.
      const blank = [...form.querySelectorAll('input:not([hidden])')].find(x => !x.value.trim());
      if (blank) { say(form, 'Please type your answer.'); blank.focus(); return; }
      const again = form.querySelector('[data-again]');
      const fresh = form.querySelector('[data-new]');
      if (fresh && fresh.value.trim().replace(/\s+/g, ' ').length < ANSWER_MIN) { say(form, why({ reason: 'short' })); return; }
      if (again && again.value !== fresh.value) { say(form, 'The two answers don’t match.'); return; }
      btn.disabled = true; say(form, 'Checking…');
      let r;
      try { r = await send(form); } catch { btn.disabled = false; say(form, 'I can’t reach the workroom right now. Please check your connection and try again.'); return; }
      btn.disabled = false;
      if (r && r.ok) { done(r); return; }
      say(form, why(r || {}));
      if (r && r.wait > 0) hold(form, r.wait);
      const first = form.querySelector('input:not([hidden])');
      if (first && r && r.reason === 'wrong') { first.value = ''; first.focus(); }
    };
  }

  /* The hidden user name lets a phone's password manager save the answer under
     one entry and offer it next time. */
  const field = (id, label, auto, extra = '') => `
    <label for="${id}">${label}</label>
    <div class="door-field">
      <input id="${id}" type="password" autocomplete="${auto}" autocapitalize="none" autocorrect="off" spellcheck="false" required ${extra}>
      <button type="button" class="link" data-show="${id}" aria-pressed="false">Show</button>
    </div>`;
  const USER = '<input hidden type="text" name="username" autocomplete="username" value="almari-workroom">';

  function paintDoor(state) {
    let el = q('#door');
    if (!el) { el = document.createElement('main'); el.id = 'door'; document.body.prepend(el); }
    const settingUp = state === 'setup';
    el.innerHTML = `
      <form class="door-card" method="post" autocomplete="on" novalidate>
        <p class="door-name">${BOARD_TITLE}</p>
        <h1>${settingUp ? 'Choose your answer' : QUESTION}</h1>
        ${USER}
        ${settingUp ? `
          <p class="door-note">The workroom will ask “${QUESTION}” every time. Friends could guess a real nickname, so pick three or four random words instead. Capital letters and extra spaces don’t matter.</p>
          ${field('doorNew', 'Your answer', 'new-password', 'data-new')}
          ${field('doorAgain', 'Your answer again', 'new-password', 'data-again')}` : state === 'ask' ? `
          ${field('doorAnswer', 'Your answer', 'current-password')}` : ''}
        <p class="door-say" role="status" aria-live="polite"></p>
        ${state === 'ask' || settingUp ? `<button class="btn primary" type="submit">${settingUp ? 'Save my answer' : 'Open the workroom'}</button>` : ''}
        ${state === 'offline' ? '<button class="btn primary" type="button" id="doorRetry">Try again</button>' : ''}
      </form>`;
    const form = el.querySelector('form');
    if (state === 'offline') {
      say(form, 'I can’t reach the workroom right now. Please check your connection.');
      q('#doorRetry').onclick = ask;
      form.onsubmit = e => e.preventDefault();
      return;
    }
    if (state === 'unset') {
      say(form, setupCode ? why({ reason: 'link' }) : 'No answer has been set yet. The owner sets it with a private setup link.');
      return;
    }
    if (settingUp) wireForm(form, f => call('set_answer', { p_code: setupCode, p_answer: f.querySelector('#doorNew').value }), letIn);
    else {
      wireForm(form, f => call('unlock', { p_answer: f.querySelector('#doorAnswer').value, p_device: device }), letIn);
      if (state === 'ask' && setupCode) say(form, why({ reason: 'link' }));
    }
    const first = form.querySelector('input:not([hidden])');
    if (first) first.focus();
  }

  /** Works out what the door should say, and says it. */
  async function ask() {
    shut(true);
    let s;
    try { s = await call('status', { p_token: session ? session.token : null, p_code: setupCode }); }
    catch {
      /* Offline with a session that has not run out: the board keeps working
         from this device's copy, as it always has. With no copy there is only
         the plan as first written, and an edit made on top of that would later
         replace the team's row, so it waits. A setup link needs the server. */
      if (session && !setupCode && hasCopy()) { comeIn(); return; }
      paintDoor('offline'); return;
    }
    if (s.setup) { paintDoor('setup'); return; }
    if (s.open) { comeIn(); return; }
    session = null; keep();
    tidy();
    paintDoor(s.set ? 'ask' : 'unset');
  }

  /* Once the door shuts, this device should not go on holding the boards'
     text. A copy with edits that never reached the server is kept, because
     deleting it would lose somebody's work; it goes up after the next answer.
     A copy with no mark at all is from before the door existed: kept too. */
  function tidy() {
    try {
      for (const board of ['workroom', 'workbench']) {
        if (localStorage.getItem(`almari-${board}-unsent`) !== '0') continue;
        localStorage.removeItem(`almari-${board}-state`);
        // The Workbench's former name. Left there, board.js would carry the old
        // copy across again on the next visit.
        if (board === 'workbench') localStorage.removeItem('almari-cuttingroom-state');
      }
    } catch { /* private mode: nothing was kept */ }
  }
  function hasCopy() {
    try { return localStorage.getItem(`almari-${BOARD_KEY}-state`) !== null; } catch { return false; }
  }

  /** Resolves when the boards may be shown. */
  function opened() {
    if (!on()) { shut(false); return Promise.resolve(); }
    if (!waiting) { waiting = new Promise(r => { open = r; }); recall(); ask(); }
    return waiting;
  }

  /* The server says the session is over. Shut the door over whatever is on
     screen; board.js waits on opened() and then sends what it was holding. */
  function ended(over) {
    recall();  // another tab may already have been answered, or the answer changed
    if (session && session.token === over) session = null;
    keep();
    return opened();
  }

  async function board(name, body) {
    const token = session ? session.token : null;
    const r = await call(name, { p_token: token, p_board: SYNC.row, ...body });
    if (r.ok) return r;
    if (r.reason === 'locked') { const e = new Error('locked'); e.locked = true; e.token = token; throw e; }
    throw new Error(`${name} ${r.reason}`);
  }

  async function lock() {
    const token = session && session.token;
    session = null; keep();
    // Told, not asked: the door shuts here even when the server cannot hear.
    try { await call('lock', { p_token: token }); } catch { /* it ends by itself within 12 hours */ }
    tidy();
    location.reload();
  }

  function change() {
    const box = q('#modal');
    box.hidden = false;
    box.innerHTML = `
      <form class="sheet door-change" method="post" novalidate>
        <h3>Change the answer</h3>
        <p class="phase-note">Everybody else who has the workroom open will be asked for the new one.</p>
        ${USER}
        ${field('doorNow', 'The answer now', 'current-password')}
        ${field('doorNew', 'The new answer', 'new-password', 'data-new')}
        ${field('doorAgain', 'The new answer again', 'new-password', 'data-again')}
        <p class="door-say" role="status" aria-live="polite"></p>
        <button class="btn primary" type="submit">Save the new answer</button>
        <button class="link" type="button" id="doorCancel">Cancel</button>
      </form>`;
    const form = box.querySelector('form');
    const close = () => { box.hidden = true; box.innerHTML = ''; clearInterval(tick); };
    q('#doorCancel').onclick = close;
    wireForm(form, f => call('change_answer', {
      p_token: session ? session.token : null, p_current: f.querySelector('#doorNow').value,
      p_answer: f.querySelector('#doorNew').value, p_device: device,
    }), r => { session = { token: r.token, until: r.until }; device = r.device; keep(); close(); });
    form.querySelector('#doorNow').focus();
  }

  /** The two controls that sit in the header once the door is open. */
  function controls() {
    const el = q('#doorControls'); if (!el || !on()) return;
    el.innerHTML = '<button class="link" id="doorChange">Change answer</button> <button class="btn small" id="doorLock">Lock</button>';
    q('#doorChange').onclick = change;
    q('#doorLock').onclick = lock;
  }

  return { opened, ended, controls, read: () => board('read', {}), save: doc => board('save', { p_doc: doc }) };
})();
