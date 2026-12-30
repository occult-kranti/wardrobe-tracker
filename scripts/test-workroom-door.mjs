#!/usr/bin/env node
/**
 * The question at the workroom's door, end to end, against a COPY.
 *
 * Starts a throwaway Postgres with the table exactly as it stood while it was
 * open to anybody, applies supabase/workroom.sql and workroom-close.sql to it,
 * and serves the real pages with a stand-in for Supabase's API in front: every
 * request runs in the database as `anon`, with the caller's network in the
 * same header the real gateway sets. Nothing here can reach the live project.
 *
 * Needs the Postgres server binaries, and jsdom for the half that drives the
 * pages (`npm install --no-save jsdom`, or JSDOM=/path/to/jsdom). Without jsdom
 * the database half still runs and the run says what it left out. jsdom draws
 * nothing, so look at the pages in a real browser as well. As root it runs
 * Postgres as the `postgres` user, because Postgres refuses to run as root.
 */
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, chownSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS -', name, detail); }
  else { fail++; console.log('FAIL -', name, detail); }
};

/* ---------------------------------------------------------- the database -- */

const bin = process.env.PG_BIN || (() => {
  const base = '/usr/lib/postgresql';
  return join(base, readdirSync(base).sort((a, b) => b - a)[0], 'bin');
})();
const dir = mkdtempSync(join(tmpdir(), 'workroom-door-'));
const root = process.getuid() === 0;
if (root) {
  const [, , uid, gid] = readFileSync('/etc/passwd', 'utf8').split('\n').find(l => l.startsWith('postgres:')).split(':');
  chownSync(dir, +uid, +gid);
}
chmodSync(dir, 0o755);
const as = (cmd, args) => (root
  ? execFileSync('runuser', ['-u', 'postgres', '--', cmd, ...args], { stdio: 'pipe', cwd: '/' })
  : execFileSync(cmd, args, { stdio: 'pipe' }));
const PORT = 54329;
as(join(bin, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C.UTF-8']);
as(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-w', '-l', join(dir, 'log'), '-o', `-p ${PORT} -k ${dir} -c listen_addresses=''`, 'start']);

const psqlArgs = ['-h', dir, '-p', String(PORT), '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'];
const sql = text => execFileSync(join(bin, 'psql'), psqlArgs, { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const file = name => sql(readFileSync(join(ROOT, 'supabase', name), 'utf8'));

/** One request as the public sees the database: role anon, its own transaction. */
const asAnon = (text, vars = {}, headers = {}, mode = 'read write') => new Promise((resolve, reject) => {
  const flat = Object.entries({ ...vars, headers: JSON.stringify(headers) }).flatMap(([k, v]) => ['-v', `${k}=${v}`]);
  const p = execFile(join(bin, 'psql'), [...psqlArgs, ...flat], { encoding: 'utf8', maxBuffer: 1 << 26 }, (e, out, err) =>
    (e ? reject(new Error(err)) : resolve(out.trim())));
  p.stdin.end(`begin ${mode};\nset local role anon;\nset local statement_timeout = '3s';\nselect set_config('request.headers', :'headers', true) \\g /dev/null\n${text}\ncommit;\n`);
});

const doc = (note) => JSON.stringify({
  version: 1, seedRev: 4, updatedAt: '2026-08-18T21:51:18.000Z',
  people: [{ id: 'hm', name: 'Test Person', initials: 'TP', role: 'tester', tint: 'ink' }],
  tasks: [{ id: 'kept-1', title: note, group: 'now', status: 'ongoing', current: true, assignees: ['hm'], tags: ['meeting'],
    due: '', est: '', why: 'from the server', check: '', dep: '', comments: [], updatedAt: '2026-08-18T21:51:18.000Z', order: 0 }],
});
sql(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema extensions; grant usage on schema extensions to anon;
  grant usage on schema public to anon, authenticated;
  -- Supabase's own defaults: whatever is made in public is handed to anon.
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant execute on functions to anon, authenticated;
  create table public.almari_workroom (id int primary key, doc jsonb not null, updated_at timestamptz default now());
  alter table public.almari_workroom enable row level security;
  create policy "team read"  on public.almari_workroom for select using (true);
  create policy "team write" on public.almari_workroom for insert with check (true);
  create policy "team edit"  on public.almari_workroom for update using (true);
  insert into public.almari_workroom values
    (1, $d$${doc('Kept on the business board')}$d$, '2026-08-18 21:51:18+00'),
    (2, $d$${doc('Kept on the engineering board')}$d$, '2026-08-14 00:28:14+00'),
    (9999, '{"probe":true}', '2026-08-13 23:06:32+00');
`);
const prints = () => sql(`select string_agg(id || md5(doc::text) || updated_at, ',' order by id) from public.almari_workroom`);
const before = prints();

/* ---------------------------------------------------------- the API copy -- */

const FN = {
  status: ['p_token', 'p_code'], unlock: ['p_answer', 'p_device'], set_answer: ['p_code', 'p_answer'],
  change_answer: ['p_token', 'p_current', 'p_answer', 'p_device'], lock: ['p_token'],
  read: ['p_token', 'p_board'], save: ['p_token', 'p_board', 'p_doc'],
};
let network = '203.0.113.7';
let offline = false;
async function rpc(name, body, ip = network) {
  const args = FN[name].filter(k => body[k] !== undefined && body[k] !== null);
  const vars = Object.fromEntries(args.map(k => [k, k === 'p_doc' ? JSON.stringify(body[k]) : String(body[k])]));
  const list = args.map(k => `${k} => :'${k}'${k === 'p_board' ? '::int' : k === 'p_doc' ? '::jsonb' : ''}`).join(', ');
  // A saved board is longer than one command-line argument may be.
  if (vars.p_doc && vars.p_doc.length > 100000) {
    const inline = `$body$${vars.p_doc}$body$::jsonb`;
    delete vars.p_doc;
    return JSON.parse(await asAnon(`select public.workroom_${name}(${list.replace(`:'p_doc'::jsonb`, inline)});`, vars, { 'cf-connecting-ip': ip }));
  }
  return JSON.parse(await asAnon(`select public.workroom_${name}(${list});`, vars, { 'cf-connecting-ip': ip }));
}

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(req.url.split('?')[0]);
  if (path.startsWith('/rest/v1/rpc/workroom_')) {
    if (offline) { req.socket.destroy(); return; }
    let body = ''; for await (const c of req) body += c;
    try {
      const out = await rpc(path.slice('/rest/v1/rpc/workroom_'.length), JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
    } catch (e) { res.writeHead(500).end(String(e)); }
    return;
  }
  const on = path.startsWith('/fonts/') ? join(ROOT, 'public', path) : join(ROOT, path.replace(/^\/+/, ''));
  try {
    let body = await readFile(on);
    // The live address becomes this server. If that ever stops matching, the
    // guard below fails the run before a page can talk to the real project.
    if (/(tracker|build)\.js$/.test(on)) body = Buffer.from(String(body).replace(/url: 'https:\/\/[^']*'/, `url: '${ORIGIN}'`));
    res.writeHead(200, { 'Content-Type': TYPES[extname(on)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end('not found'); }
});
const ORIGIN = 'http://127.0.0.1:4181';
await new Promise(r => server.listen(4181, '127.0.0.1', r));

const ANSWER = 'copper lantern monsoon';
const NEXT = 'quiet harbour seventeen';
const reset = () => sql('delete from almari_private.workroom_tries; select almari_private.workroom_count(true, 0), almari_private.workroom_count(false, 0)');
const used = known => +sql(`select almari_private.workroom_used(${known})`);

try {
  /* --------------------------------------------------- the door, in SQL -- */
  file('workroom.sql');
  file('workroom.sql');
  check('the SQL can be run twice', true);
  check('it changes no row', prints() === before);
  check('the table is still open until the close runs', (await asAnon('select count(*) from public.almari_workroom;')) === '3');

  check('with no answer set, nobody gets in', (await rpc('unlock', { p_answer: ANSWER })).reason === 'not_set');
  for (const code of ['', 'x', '0'.repeat(40), "' or true --"]) {
    const r = await rpc('set_answer', { p_code: code, p_answer: ANSWER });
    check('a stranger cannot claim the first answer', r.ok === false && r.reason === 'link', JSON.stringify(code.slice(0, 12)));
  }
  let denied = await asAnon('select almari_private.workroom_setup_link();').catch(e => String(e));
  check('a stranger cannot make a setup link', /permission denied/.test(denied));

  const code = () => sql('select almari_private.workroom_setup_link()').split('#setup=')[1];
  const first = code(), c = code();
  check('a newer link cancels the one before', (await rpc('set_answer', { p_code: first, p_answer: ANSWER })).reason === 'link');
  sql(`update almari_private.workroom_gate set setup_until = now() - interval '1 second'`);
  check('a link that has run out does nothing', (await rpc('set_answer', { p_code: c, p_answer: ANSWER })).reason === 'link');
  const good = code();
  check('a short answer is refused', (await rpc('set_answer', { p_code: good, p_answer: '  short   1 ' })).reason === 'short');
  check('and the link survives that', (await rpc('status', { p_code: good })).setup === true);
  const [one, two] = await Promise.all([rpc('set_answer', { p_code: good, p_answer: ANSWER }), rpc('set_answer', { p_code: good, p_answer: 'somebody else entirely' })]);
  check('two people racing on one link: exactly one wins', [one, two].filter(r => r.ok).length === 1);
  const again = code();
  const set = await rpc('set_answer', { p_code: again, p_answer: ANSWER });
  check('the owner sets the answer with the link', set.ok === true && set.token.length === 64);
  check('and the link is spent', (await rpc('set_answer', { p_code: again, p_answer: NEXT })).reason === 'link');

  const kept = sql('select answer_hash from almari_private.workroom_gate');
  check('the answer is kept as bcrypt, cost 12', /^\$2[abxy]\$12\$/.test(kept));
  const dump = sql(`select coalesce(string_agg(x, ' '), '') from (select row_to_json(g)::text x from almari_private.workroom_gate g union all select row_to_json(s)::text from almari_private.workroom_sessions s union all select row_to_json(d)::text from almari_private.workroom_devices d) q`);
  check('neither the answer nor a token is anywhere in the database', !dump.includes('lantern') && !dump.includes(set.token) && !dump.includes(set.device));

  file('workroom-close.sql');
  check('closing the table keeps every row as it was', prints() === before);
  check('and keeps a copy of them', sql('select count(*) from almari_private.workroom_before_lock') === '3');
  file('workroom-close.sql');
  check('closing can be run twice', prints() === before);

  for (const [what, q] of [
    ['read', 'select * from public.almari_workroom;'],
    ['insert', `insert into public.almari_workroom values (3, '{}');`],
    ['update', `update public.almari_workroom set doc = '{}' where id = 1;`],
    ['delete', 'delete from public.almari_workroom where id = 1;'],
    ['truncate', 'truncate public.almari_workroom;'],
    ['the saved copy', 'select * from almari_private.workroom_before_lock;'],
    ['the answer', 'select answer_hash from almari_private.workroom_gate;'],
    ['the count of tries', 'delete from almari_private.workroom_tries;'],
    ['a try without the count', `select almari_private.workroom_let_in(null);`],
  ]) {
    denied = await asAnon(q).then(() => 'allowed', e => String(e));
    check(`a direct request is refused: ${what}`, /permission denied/.test(denied), denied === 'allowed' ? denied : '');
  }

  /* ------------------------------------------------- sessions and saves -- */
  const s1 = await rpc('unlock', { p_answer: ANSWER });
  check('the right answer opens', s1.ok === true);
  check('capitals and stray spaces do not matter', (await rpc('unlock', { p_answer: '  Copper  LANTERN monsoon ' })).ok === true);
  check('a session reads board 1', (await rpc('read', { p_token: s1.token, p_board: 1 })).doc.tasks[0].id === 'kept-1');
  check('and not the probe row', (await rpc('read', { p_token: s1.token, p_board: 9999 })).reason === 'board');
  for (const t of ['', 'nope', '0'.repeat(64), s1.device]) {
    check('a made-up session reads nothing', (await rpc('read', { p_token: t, p_board: 1 })).reason === 'locked');
    check('and saves nothing', (await rpc('save', { p_token: t, p_board: 1, p_doc: JSON.parse(doc('x')) })).reason === 'locked');
  }
  for (const bad of [{}, [], { tasks: [], people: [] }, { tasks: 'x', people: [] }, { tasks: [1] }]) {
    check('a document that would wipe a board is refused', (await rpc('save', { p_token: s1.token, p_board: 1, p_doc: bad })).reason === 'doc', JSON.stringify(bad));
  }
  check('nothing above changed a row', prints() === before);
  const edited = JSON.parse(doc('Changed and saved'));
  check('a session saves', (await rpc('save', { p_token: s1.token, p_board: 1, p_doc: edited })).ok === true);
  check('and reads back what it saved', (await rpc('read', { p_token: s1.token, p_board: 1 })).doc.tasks[0].title === 'Changed and saved');
  sql(`update almari_private.workroom_sessions set expires_at = now() - interval '1 second'`);
  check('an expired session reads nothing', (await rpc('read', { p_token: s1.token, p_board: 1 })).reason === 'locked');
  check('and saves nothing', (await rpc('save', { p_token: s1.token, p_board: 1, p_doc: edited })).reason === 'locked');
  const s2 = await rpc('unlock', { p_answer: ANSWER, p_device: s1.device });
  check('locking ends the session', (await rpc('lock', { p_token: s2.token })).ok && (await rpc('read', { p_token: s2.token, p_board: 1 })).reason === 'locked');

  /* --------------------------------------------------------- wrong tries -- */
  reset();
  const tries = [];
  for (let i = 0; i < 5; i++) tries.push(await rpc('unlock', { p_answer: `guess number ${i}` }, '198.51.100.1'));
  check('five wrong tries, then a wait', tries.slice(0, 4).every(r => r.reason === 'wrong' && r.wait === 0) && tries[4].wait > 890,
    tries.map(r => `${r.left}/${r.wait}`).join(' '));
  let r = await rpc('unlock', { p_answer: ANSWER }, '198.51.100.1');
  check('during the wait even the right answer is refused', r.reason === 'wait' && r.wait > 0);
  r = await rpc('unlock', { p_answer: ANSWER, p_device: 'f'.repeat(64) }, '198.51.100.1');
  check('a made-up device mark does not reset the count', r.reason === 'wait');
  sql(`update almari_private.workroom_tries set locked_until = now() - interval '1 second' where locked_until is not null`);
  for (let i = 0; i < 5; i++) r = await rpc('unlock', { p_answer: `guess again ${i}` }, '198.51.100.1');
  check('the next wait is twice as long', r.wait > 1790 && r.wait <= 1800, `${r.wait}s`);
  check('another network is not held up', (await rpc('unlock', { p_answer: ANSWER }, '198.51.100.2')).ok === true);

  reset();
  for (let i = 0; i < 5; i++) r = await rpc('unlock', { p_answer: `v6 guess ${i} here` }, `2001:db8:1:2::${i + 1}`);
  check('changing address inside one IPv6 network does not help', r.wait > 0);

  reset();
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => rpc('unlock', { p_answer: `burst guess ${i}` }, '198.51.100.9')));
  const looked = burst.filter(x => x.reason === 'wrong').length;
  check('thirty tries at once: at most five are looked at', looked <= 5 && burst.every(x => !x.ok), `${looked} looked at, ${burst.filter(x => x.reason === 'busy').length} turned away`);

  reset();
  for (let i = 0; i < 4; i++) await rpc('unlock', { p_answer: `nearly there ${i}` }, '198.51.100.20');
  check('a right answer does not use up the day', used(false) === 4 && (await rpc('unlock', { p_answer: ANSWER }, '198.51.100.21')).ok && used(false) === 4);
  sql('select almari_private.workroom_count(false, 99)');
  await rpc('unlock', { p_answer: 'the hundredth guess' }, '198.51.100.30');
  r = await rpc('unlock', { p_answer: ANSWER }, '198.51.100.31');
  check('a hundred wrong tries in a day shut out every unknown device', r.reason === 'wait' && r.wait > 0 && r.wait <= 86400, `${r.wait}s, until midnight UTC`);
  check('but not one that has been in before', (await rpc('unlock', { p_answer: ANSWER, p_device: s1.device }, '198.51.100.31')).ok === true);
  for (let i = 0; i < 10; i++) r = await rpc('unlock', { p_answer: `stolen phone ${i}`, p_device: s1.device }, `198.51.100.${40 + i}`);
  check('a known device has a limit too, whatever network it is on', r.wait > 0);

  /* Asking without being counted. The API can be made to fail after the answer
     was looked at, and a failure rolls back an ordinary count. */
  reset();
  const probe = async (words, mode, tail = x => x, vars = {}) => asAnon(tail(`public.workroom_unlock(:'a', nullif(:'d', ''))`), { a: words, d: '', ...vars }, { 'cf-connecting-ip': '198.51.100.90' }, mode).then(() => 'fine', e => String(e).match(/ERROR:.*/)[0]);
  const plain = x => `select ${x};`;
  const right = await probe(ANSWER, 'read only', plain), wrong = await probe('not the answer', 'read only', plain);
  check('a read-only request says the same thing for right and wrong', right === wrong && /read-only/.test(right), right);
  const cast = x => `with s as materialized (select ${x} r) select (r ->> 'reason')::int from s;`;
  await probe('not the answer', 'read write', cast);
  check('a try whose request is made to fail is counted all the same', used(false) === 1 && sql('select count(*) from almari_private.workroom_tries') === '0');
  sql('select almari_private.workroom_count(false, 99)');
  await probe('not the answer', 'read write', cast);
  check('so a hundred of those shut the door too', (await rpc('unlock', { p_answer: ANSWER }, '198.51.100.91')).reason === 'wait');
  const knownDevice = (await (async () => { reset(); return rpc('unlock', { p_answer: ANSWER }); })()).device;
  sql('select almari_private.workroom_count(true, 99)');
  await probe('not the answer', 'read write', cast, { d: knownDevice });
  check('and the same for a device that has been in', (await rpc('unlock', { p_answer: ANSWER, p_device: knownDevice })).reason === 'wait' && (await rpc('unlock', { p_answer: ANSWER })).ok);

  /* Strangers keeping the lock busy must not take the owner's turn. */
  reset();
  const hog = asAnon(`select public.workroom_unlock('a stranger who takes a while'); select pg_sleep(1.5);`, {}, { 'cf-connecting-ip': '198.51.100.92' });
  await new Promise(x => setTimeout(x, 700));
  check('while a stranger holds the turn, other strangers wait', (await rpc('unlock', { p_answer: ANSWER }, '198.51.100.93')).reason === 'busy');
  check('and a device that has been in does not', (await rpc('unlock', { p_answer: ANSWER, p_device: knownDevice }, '198.51.100.93')).ok === true);
  await hog;

  reset();
  const s3 = await rpc('unlock', { p_answer: ANSWER });
  check('changing it needs the answer now', (await rpc('change_answer', { p_token: s3.token, p_current: 'not the answer', p_answer: NEXT })).reason === 'wrong');
  check('and a session', (await rpc('change_answer', { p_token: '0'.repeat(64), p_current: ANSWER, p_answer: NEXT })).reason === 'locked');
  const other = await rpc('unlock', { p_answer: ANSWER });
  const changed = await rpc('change_answer', { p_token: s3.token, p_current: ANSWER, p_answer: NEXT });
  check('with both, it changes', changed.ok === true);
  check('the old answer stops working', (await rpc('unlock', { p_answer: ANSWER })).reason === 'wrong');
  check('every other session ends', (await rpc('read', { p_token: other.token, p_board: 1 })).reason === 'locked');
  check('the one that changed it stays in', (await rpc('read', { p_token: changed.token, p_board: 1 })).ok === true);
  const forgot = code();
  check('making a new link leaves the present answer working', (await rpc('unlock', { p_answer: NEXT })).ok === true);
  check('a forgotten answer is replaced with it', (await rpc('set_answer', { p_code: forgot, p_answer: ANSWER })).ok === true);
  for (const odd of ["'; drop table x; --", 'x'.repeat(5000), '\u0000'.replace('\u0000', ' '), '🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑']) {
    r = await rpc('unlock', { p_answer: odd }, '198.51.100.77');
    check('an odd answer is only a wrong answer', r.reason === 'wrong', JSON.stringify(odd.slice(0, 14)));
  }

  /* ------------------------------------------------------- the pages ------ */
  const { JSDOM, VirtualConsole } = await import(process.env.JSDOM || 'jsdom').then(m => m.default || m, () => ({}));
  if (!JSDOM) {
    console.log('SKIPPED - the pages: jsdom is not installed');
  } else {
    sql(`update almari_private.workroom_gate set answer_hash = null; delete from almari_private.workroom_sessions; delete from almari_private.workroom_devices;
         update public.almari_workroom set doc = $d$${doc('Kept on the business board')}$d$ where id = 1`);
    reset();
    const PAGE = `${ORIGIN}/company/tracker.html`;
    const errors = [], pages = [];
    const until = async (what, test, ms = 15000) => {
      const end = Date.now() + ms;
      for (;;) {
        let ok = false; try { ok = await test(); } catch { /* not there yet */ }
        if (ok) return;
        if (Date.now() > end) throw new Error('waited too long for ' + what);
        await new Promise(r => setTimeout(r, 25));
      }
    };
    /* One browser: a store that outlives its tabs, which is what the wait, the
       device mark and the unsent edits have to cope with. */
    const newBrowser = () => {
      const kept = new Map();
      const storage = {
        getItem: k => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => { kept.set(k, String(v)); },
        removeItem: k => { kept.delete(k); }, clear: () => kept.clear(),
      };
      const visit = async url => {
        const con = new VirtualConsole();
        con.on('jsdomError', e => { if (!/Not implemented|fontshare|Could not (load|parse)/.test(e.message)) errors.push(e.message); });
        const dom = await JSDOM.fromURL(url, {
          runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: con,
          beforeParse(w) {
            Object.defineProperty(w, 'localStorage', { value: storage });
            w.matchMedia = () => ({ matches: false, addEventListener() {} });
            w.scrollTo = () => {};
            w.fetch = (u, o) => { if (!String(u).startsWith(ORIGIN)) errors.push('LIVE ' + u); return fetch(u, { ...o, referrerPolicy: undefined }); };
          },
        });
        const w = dom.window, $ = q => w.document.querySelector(q);
        const page = {
          w, $, kept, run: code => w.eval(code),
          text: () => { const c = w.document.body.cloneNode(true); c.querySelectorAll('script, style').forEach(e => e.remove()); return c.textContent; },
          title: () => $('#door h1')?.textContent, says: () => $('.door-say')?.textContent || '',
          shows: q => { for (let e = $(q); e; e = e.parentElement) if (w.getComputedStyle(e).display === 'none' || e.hidden) return false; return !!$(q); },
          type: (q, v) => { $(q).value = v; $(q).dispatchEvent(new w.Event('change', { bubbles: true })); },
          press: q => { if (!$(q)) throw new Error('nothing to press: ' + q); $(q).click(); },
          send: form => { const b = $(`${form} [type=submit]`); if (!b.disabled) $(form).dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); },
          answered: () => until('a reply', () => !/^(Checking…)?$/.test($('.door-say').textContent)),
          close: () => w.close(),
        };
        pages.push(page);
        await until('the page', () => w.document.readyState === 'complete' && (page.shows('.shell') || $('.door-card')));
        return page;
      };
      return { visit, kept };
    };
    const answer = async (p, words) => { p.type('#doorAnswer', words); p.send('.door-card'); await until('the board', () => p.shows('.shell')); };
    const has = title => `STATE.tasks.some(t => t.title === ${JSON.stringify(title)})`;
    const onServer = words => sql('select doc::text from public.almari_workroom where id = 1').includes(words);
    const all = b => JSON.stringify([...b.kept]);

    const mine = newBrowser();
    let p = await mine.visit(PAGE);
    check('before an answer is set, the page says so and shows no board', p.says().includes('No answer has been set') && !p.shows('.shell'));
    check('and offers no form to a stranger', !p.$('#door input:not([hidden])') && !p.$('#door [type=submit]'));
    p.close();

    const link = () => sql(`select almari_private.workroom_setup_link('${PAGE}')`);
    p = await mine.visit(link());
    check('the setup link opens "Choose your answer"', p.title() === 'Choose your answer');
    check('and leaves the address bar at once', !p.w.location.href.includes('setup'));
    p.type('#doorNew', 'too short'); p.type('#doorAgain', 'too short'); p.send('.door-card');
    check('a short answer is explained', p.says().includes('at least 10'));
    p.type('#doorNew', ''); p.send('.door-card');
    check('an empty answer is not sent', p.says().includes('type your answer'));
    p.type('#doorNew', ANSWER); p.type('#doorAgain', NEXT); p.send('.door-card');
    check('two different answers are caught', p.says().includes('don’t match'));
    p.press('[data-show=doorNew]');
    check('Show shows what was typed', p.$('#doorNew').type === 'text' && p.$('#doorAgain').type === 'password');
    p.type('#doorAgain', ANSWER); p.send('.door-card');
    await until('the board', () => p.shows('.shell') && p.text().includes('Kept on the business board'));
    check('saving it opens the board, with what was saved there', true);
    check('the browser never keeps the answer', !all(mine).toLowerCase().includes('lantern'));

    const spent = link(); sql(`update almari_private.workroom_gate set setup_until = now() where only_row`);
    const late = await newBrowser().visit(spent);
    check('a spent link says so, and asks the question', late.says().includes('already been used or has run out') && late.title() === 'What’s my nickname?');
    late.close();

    const theirs = newBrowser();
    let o = await theirs.visit(PAGE);
    check('a second visitor gets the question', o.title() === 'What’s my nickname?');
    check('and nothing of the board is on screen or stored', !o.shows('.shell') && !o.text().includes('Kept on') && !all(theirs).includes('Kept on'));
    o.w.document.body.setAttribute('data-door', 'open');
    check('forcing the page open by hand still shows no work, saved or planned', !o.text().includes('Kept on') && !o.$('.task, .lane-task'));
    o.w.document.body.setAttribute('data-door', 'shut');
    for (let i = 0; i < 5; i++) {
      o.type('#doorAnswer', `a wrong guess ${i}`); o.send('.door-card'); await o.answered();
      if (i === 1) check('it counts down', o.says().includes('3 tries left'), o.says());
    }
    check('five wrong answers hold the button and say how long', o.says().includes('15 minutes') && o.$('#door [type=submit]').disabled, o.says());
    o.close(); theirs.kept.clear();
    o = await theirs.visit(PAGE);
    o.type('#doorAnswer', ANSWER); o.send('.door-card'); await o.answered();
    check('clearing the browser does not clear the wait', o.says().includes('Too many wrong answers') && !o.shows('.shell'));
    o.close(); reset();

    p.press('#signIn'); p.press('[data-who="hm"]');
    p.press('#newTaskBtn'); p.type('#drTitle', 'Written on my phone');
    await until('the save', () => mine.kept.get('almari-workroom-unsent') === '0' && onServer('Written on my phone'));
    o = await theirs.visit(PAGE); await answer(o, ANSWER.toUpperCase());
    await until('the other device', () => o.run(has('Written on my phone')));
    check('what one device saves, another reads', true);
    check('the board says it is shared', o.$('#syncState').textContent.includes('Shared'));

    const b = await mine.visit(`${ORIGIN}/company/build.html`);
    await until('the other board', () => b.shows('.shell') && b.run(has('Kept on the engineering board')));
    check('one answer opens the other board too', b.run('BOARD_TITLE') === 'The Tech Workbench');
    b.close();

    /* The session runs out while the board is on screen, mid-edit. */
    const edit = title => p.run(`{ const t = STATE.tasks.find(x => x.id === 'kept-1'); t.title = ${JSON.stringify(title)}; touch(t); persist(); }`);
    sql(`update almari_private.workroom_sessions set expires_at = now() - interval '1 second'`);
    edit('Edited as time ran out');
    await until('the question', () => p.$('#doorAnswer'));
    check('when a session ends, the question covers the board', !p.shows('.shell'));
    check('an edit that did not get through is kept on the device', mine.kept.get('almari-workroom-state').includes('Edited as time ran out'));
    await answer(p, ANSWER);
    await until('the edit', () => onServer('Edited as time ran out'));
    check('and goes up after the next answer', mine.kept.get('almari-workroom-unsent') === '0' || await until('the mark', () => mine.kept.get('almari-workroom-unsent') === '0').then(() => true));

    offline = true;
    edit('Edited on a train');
    await until('the notice', () => p.$('#syncState').textContent.includes('Not sent yet'));
    check('offline, it says the edit has not been sent', true);
    p.close(); p = await mine.visit(PAGE);
    await until('the board', () => p.shows('.shell') && p.run(has('Edited on a train')));
    check('offline with time left, the board still opens', true);
    offline = false;
    await until('the edit', () => onServer('Edited on a train'));
    check('back online, the edit goes up by itself', true);

    /* Two tabs, one of them cut off mid-save. */
    await until('the save', () => mine.kept.get('almari-workroom-unsent') === '0');
    const tab2 = await mine.visit(PAGE);
    await until('the second tab', () => tab2.shows('.shell') && tab2.run(has('Edited on a train')));
    offline = true;
    p.run(`{ const t = STATE.tasks.find(x => x.title === 'Written on my phone'); t.title = 'Kept by the first tab'; touch(t); persist(); }`);
    await until('the notice', () => p.$('#syncState').textContent.includes('Not sent yet'));
    tab2.run('persist()');
    await until('the second tab', () => tab2.run('!SYNCING'));
    check('a second tab does not write over an edit the first has kept', mine.kept.get('almari-workroom-state').includes('Kept by the first tab'));
    p.close(); offline = false;
    await until('the edit', () => onServer('Kept by the first tab'));
    check('and sends it when the first is gone', true);
    tab2.close(); p = await mine.visit(PAGE);
    await until('the board', () => p.shows('.shell') && p.run(has('Kept by the first tab')));

    /* A teammate saves while a drawer is open here, then a note is added here. */
    if (o.$('#doorAnswer')) await answer(o, ANSWER);  // their session ran out above too
    await until('them to catch up', () => o.run(has('Edited on a train')));
    p.run(`OPEN_TASK = 'kept-1'; paintDrawer()`); p.type('#drComment', 'half a note');
    o.run(`{ const t = STATE.tasks.find(x => x.id === 'kept-1'); t.est = '3 days'; touch(t); persist(); }`);
    await until('their edit', () => p.run(`STATE.tasks.find(x => x.id === 'kept-1').est === '3 days'`));
    check('a half-written note survives a teammate saving', p.$('#drComment').value === 'half a note');
    p.press('#drAddComment');
    await until('the note', () => onServer('half a note') && onServer('3 days'));
    check('and is saved on top of what they saved', true);

    /* Two devices in the same moment: the later save has not seen the first. */
    sql(`update public.almari_workroom set doc = jsonb_set(doc, '{tasks}', (select jsonb_agg(t) from jsonb_array_elements(doc -> 'tasks') t where t ->> 'title' <> 'Kept by the first tab')) where id = 1`);
    await until('the row', () => onServer('Kept by the first tab'));
    check('an edit another device wrote over goes up again', true);

    p.type('#drComment', 'typed as time ran out');
    sql(`update almari_private.workroom_sessions set expires_at = now() - interval '1 second'`);
    await until('the question', () => p.$('#doorAnswer') && o.$('#doorAnswer'));
    await answer(p, ANSWER);
    await until('the redraw', () => mine.kept.get('almari-workroom-state'));
    p.run('render()');
    check('a half-written note survives the question too', p.$('#drComment').value === 'typed as time ran out');
    await answer(o, ANSWER);

    sql(`update almari_private.workroom_sessions set expires_at = now() + interval '1 hour'`);
    const bare = mine.kept.get('almari-workroom-state'); mine.kept.delete('almari-workroom-state');
    offline = true;
    const none = await mine.visit(PAGE);
    check('offline with time left but no copy, it waits instead of showing the first plan', !none.shows('.shell') && none.says().includes('can’t reach'));
    none.close(); offline = false; mine.kept.set('almari-workroom-state', bare);

    o.run(`{ const q = STATE.people[0]; q.tint = 'ink"><img src=x data-planted>'; const t = STATE.tasks[0]; t.status = 'next"><b data-planted>'; render(); }`);
    check('markup planted in a saved board is shown as text, not run', !o.$('[data-planted]'));
    o.close(); o = await theirs.visit(PAGE);
    await until('the other device', () => o.shows('.shell'));

    offline = true;
    const cut = await newBrowser().visit(PAGE);
    check('offline with no session, it says why and offers another go', cut.says().includes('can’t reach') && !!cut.$('#doorRetry') && !cut.shows('.shell'));
    offline = false; cut.press('#doorRetry');
    await until('the question', () => cut.$('#doorAnswer'));
    check('and that go works', cut.title() === 'What’s my nickname?');
    cut.close();

    await until('the save', () => mine.kept.get('almari-workroom-unsent') === '0');
    p.press('#doorChange');
    p.type('#doorNow', 'not the answer'); p.type('#doorNew', NEXT); p.type('#doorAgain', NEXT); p.send('.door-change');
    await p.answered();
    check('changing it with the wrong answer is refused', p.says().includes('not it'), p.says());
    p.type('#doorNow', ANSWER); p.send('.door-change');
    await until('the change', () => p.$('#modal').hidden);
    await until('the other device', () => o.$('#doorAnswer'));
    check('changing the answer asks everybody else again', !o.shows('.shell') && p.shows('.shell'));
    check('and their copy is cleared', !all(theirs).includes('Edited on a train'));
    p.press('#doorLock');
    await until('the lock', () => !JSON.parse(mine.kept.get('almari-workroom-door')).token && !all(mine).includes('Edited on a train'));
    check('Lock ends it here, and clears the copy on the device', sql('select count(*) from almari_private.workroom_sessions') === '0');
    p.close(); p = await mine.visit(PAGE);
    check('and the question is back', p.title() === 'What’s my nickname?');
    await answer(p, NEXT);
    await until('the board', () => p.run(has('Edited on a train')));
    check('the new answer opens it with everything there', true);

    /* A device that used the board before the door existed. */
    const old = newBrowser();
    const august = JSON.parse(doc('Never got through in August')); august.tasks[0].updatedAt = '2027-01-01T00:00:00.000Z';
    old.kept.set('almari-workroom-state', JSON.stringify(august));
    const q = await old.visit(PAGE);
    check('an old copy on a device does not open the board', !q.shows('.shell') && !q.text().includes('August'));
    await answer(q, NEXT);
    await until('the old edit', () => onServer('Never got through in August'));
    check('and its unsent work is not lost', true);

    check('row 9999 is as it was', sql('select doc::text from public.almari_workroom where id = 9999') === '{"probe": true}');
    check('the pages throw nothing and never call the live project', errors.length === 0, errors.slice(0, 3).join(' | '));
    pages.forEach(x => x.close());
  }
} catch (e) {
  fail++; console.log('FAIL - the run stopped:', e.stack || e);
} finally {
  server.close();
  try { as(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop']); } catch { /* already down */ }
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
