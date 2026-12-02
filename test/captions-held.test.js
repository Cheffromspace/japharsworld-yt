// Everything-is-OK#996, the service half: a caption ask is answered about the video ticket the asking client's player
// asked for last in the shard, held or counted (src/server.js, playerAsked), and about the shard's last counted play
// when that client has none. The real app over a real Store; `playback` holds a player's ticket request until the test
// lets it go (the ticket route's `await playback.location(...)`), `captions` records which video it was asked about.
// The issue's "Wanted with the fix": a service test that asks for captions while a ticket is held. Each test here fails
// on the code before the fix (staging a4b15cd), which answered about store.lastPlayed(shard) only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { config as base } from '../src/config.js';

const PLAYER = 'NSPlayer/12.00.19041.5794 WMFSDK/12.00.19041.5794'; // a PC player (AVPro): held, then counted
const RESOLVER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'; // VRChat's yt-dlp resolver on a PC
const QUEST = 'stagefright/1.2 (Linux;Android 12)'; // the Quest's player on a .m3u8 ticket
const TABLET = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)'; // the world's status asks ('string')
const IDS = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'];
const OTHER = { 'x-forwarded-for': '203.0.113.7' }; // another visitor (clientIp honours it from loopback)
const B = { 'x-forwarded-for': '198.51.100.9' }; // a third visitor, another documentation-range address

async function setup(t, { store = new Store({ path: ':memory:', shards: 2, pool: 50, pinHours: 24 }), tickets: given = null, restricted = new Set(), ticketPin = false } = {}) {
  const config = { ...base, shards: 2, pool: store.pool, metricsPath: '', publicUrl: 'http://pub', homeRelay: false, ticketPin };
  const pending = []; // { id, release }
  const atOnce = new Set();
  const built = new Set(); // #1029's pin tests: a video whose build is ready (a hold released, or answered at once)
  const fileOf = (id) => `http://127.0.0.1:9/${id}.mp4`;
  // With ticketPin, peek reports a released video's build as ready, so the ticket route sets a pin (pins.set needs
  // job.url) and pinned() keeps it (state ready, the same url, over a minute left); its codec is known (H.264), as an
  // unread one (undefined) leaves the answer unpinned (#749's codecUnread). Without it, as before: no job.
  const peek = ticketPin ? (data) => (built.has(data.id) ? { state: 'ready', url: fileOf(data.id), expiresMs: Date.now() + 3600_000, format: 'progressive', codec: 'avc1' } : null) : () => null;
  const playback = { jobs: new Map(), peek, status: () => ({ state: 'building' }), start() {}, wouldBuild: () => true,
    restricted: (id) => restricted.has(id),
    location(data) {
      const where = { location: fileOf(data.id), via: 'tunelio', ready: true };
      if (atOnce.has(data.id)) { built.add(data.id); return Promise.resolve(where); }
      return new Promise((resolve) => pending.push({ id: data.id, release: () => { built.add(data.id); resolve(where); } }));
    } };
  const asked = []; // [kind, video id] the captions fake was asked about
  const tracksOf = (id) => [{ i: 0, code: id.slice(0, 2), name: id.slice(0, 2), auto: true }];
  const captions = {
    async tracks(id, lang) { asked.push(['tracks', id]); return { id, lang, available: true, tracks: tracksOf(id), track: -1 }; },
    async get(id, lang) { asked.push(['list', id]); return { id, lang, available: true, tracks: tracksOf(id), track: 0, lines: [[0, 1, `a line of ${id}`]] }; },
    async track(id, i, lang) { asked.push(['track', id]); return { id, lang, available: true, tracks: tracksOf(id), track: i, lines: [[0, 1, `a line of ${id}`]] }; },
    warm(id) { warmed.push(id); } };
  const warmed = []; // video ids captions.warm was called with (the ticket route warms at the count)
  const logs = [];
  // Conditions waited on: checked again at every log line and every closed connection, the two signals the server gives.
  const waiters = new Set();
  const poke = () => { for (const w of waiters) w(); };
  const until = (cond, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`timed out waiting for ${what}`)); }, 5000);
    const check = () => { if (cond()) { clearTimeout(timer); waiters.delete(check); resolve(); } };
    waiters.add(check);
    check();
  });
  const app = createApp({ config, store, playback, captions, tunelio: { enabled: true }, log: (l) => { try { logs.push(JSON.parse(l)); } catch { /* request lines */ } poke(); } });
  const server = http.createServer(app);
  let closed = 0; // connections the server saw close (a player that drops its request closes its connection)
  server.on('connection', (socket) => socket.on('close', () => { closed++; poke(); }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  const ticketsOf = (shard) => store.allocate(shard, IDS.map((id) => ({ kind: 'video', data: { id, title: id, seconds: 600, live: false } })));
  const tickets = given ?? ticketsOf(0);
  const plays = [];
  const turn = () => new Promise((done) => setImmediate(done));
  // A player's request for ticket n: resolves once it has reached the hold (or been answered at once).
  const play = async (n, { headers = {}, ua = PLAYER, shard = 0, path = String(n) } = {}) => {
    const ac = new AbortController();
    const before = pending.length;
    let status = null;
    const p = fetch(`${url}/v1/${shard}/${path}`, { redirect: 'manual', headers: { 'user-agent': ua, ...headers }, signal: ac.signal }).then((r) => { status = r.status; return r.status; }, () => 'dropped');
    plays.push(p);
    for (let i = 0; i < 5000 && status == null && pending.length === before; i++) await turn();
    const hold = pending.length > before ? pending[pending.length - 1] : null;
    // drop: the player gives the request up; resolves once the server has seen its connection close (#1029's check
    // reads that socket). end: this very hold ends; resolves with the ticket route's line for it, `play` or `play_gone`.
    const drop = async () => { const c0 = closed; ac.abort(); await until(() => closed > c0, `ticket ${n}'s connection to close`); };
    const end = async () => {
      const i = pending.indexOf(hold);
      assert.ok(i >= 0, `ticket ${n}'s hold is pending`);
      const from = logs.length;
      pending.splice(i, 1)[0].release();
      const line = () => logs.slice(from).find((l) => (l.event === 'play' || l.event === 'play_gone') && l.n === n && l.shard === shard);
      await until(line, `ticket ${n}'s play or play_gone line`);
      return line();
    };
    return { drop, end, done: p, held: hold != null };
  };
  const idOf = (n) => IDS[tickets.indexOf(n)];
  // Lets the (oldest) hold on ticket n go, and waits until its play is counted (store.markPlayed runs before the 302); for
  // a request its player dropped, the hold's own end() instead, as it is not counted (#1029).
  const release = async (n) => {
    const i = pending.findIndex((h) => h.id === idOf(n));
    assert.ok(i >= 0, `ticket ${n} is held`);
    pending.splice(i, 1)[0].release();
    for (let k = 0; k < 5000 && !(store.lastPlayed(0)?.n === n && store.lastPlayed(0)?.videoId === idOf(n)); k++) await turn();
    assert.equal(store.lastPlayed(0)?.n, n, `ticket ${n}'s play counted`);
  };
  const cc = async (path, headers = {}, shard = 0) => {
    const r = await fetch(`${url}/v1/${shard}/${path}`, { headers: { 'user-agent': TABLET, ...headers } });
    return { status: r.status, body: await r.json() };
  };
  t.after(async () => {
    while (pending.length) pending.shift().release();
    await Promise.allSettled(plays);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const linesOf = (event, n) => logs.filter((l) => l.event === event && l.n === n);
  return { store, tickets, ticketsOf, play, release, cc, asked, logs, linesOf, warmed, atOnce, idOf, pending, url, app };
}

test('#996: a caption ask during a held play is answered about the held ticket, not the last counted one; a restart answers the last counted', async (t) => {
  const store = new Store({ path: ':memory:', shards: 2, pool: 50, pinHours: 24 });
  const a = await setup(t, { store });
  const [t0, t1] = a.tickets;
  store.markPlayed(0, t0, IDS[0]); // the room played ticket 0 earlier
  assert.equal((await a.play(t1)).held, true, 'ticket 1 is held');
  for (const [path, kind] of [['cc?l=en', 'tracks'], ['cc/en', 'list'], ['cc/0', 'track'], ['cc/native', 'list']]) {
    const r = await a.cc(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.body.t, t1, `${path}: answered for the held ticket (was ticket ${t0}, the last counted)`);
    assert.equal(r.body.tracks[0].code, IDS[1].slice(0, 2), `${path}: the held video's own list`);
    assert.deepEqual(a.asked.at(-1), [kind, IDS[1]], `${path}: looked up for the held video`);
  }
  assert.equal(store.lastPlayed(0).n, t0, 'nothing counted yet: lastPlayed unchanged');
  const lines = a.logs.filter((l) => l.event === 'captions_held');
  assert.deepEqual(lines.map((l) => [l.n, l.id, l.kind, l.reason]), [[t1, IDS[1], 'tracks', null], [t1, IDS[1], 'list', null], [t1, IDS[1], 'track', null], [t1, IDS[1], 'native', null]]);
  assert.ok(lines.every((l) => Number.isInteger(l.held) && l.held >= 0), 'held: ms since the player asked');
  // The hold ends: counted, the same answer, and no captions_held line any more (it is the last counted play now).
  await a.release(t1);
  assert.equal((await a.cc('cc?l=en')).body.t, t1);
  assert.equal(a.logs.filter((l) => l.event === 'captions_held').length, 4, 'no captions_held once the asked ticket is the counted one');
  // The room picks ticket 2: held, and this client's asks follow it.
  await a.play(a.tickets[2]);
  assert.equal((await a.cc('cc?l=en')).body.t, a.tickets[2]);
  // A restart (a new app over the same database) forgets the per-client records: the last counted play, as before.
  const b = await setup(t, { store, tickets: a.tickets });
  assert.equal((await b.cc('cc?l=en')).body.t, t1, 'a fresh app answers about lastPlayed');
});

test('#996: a fresh shard during the first held play answers about it, not 404 nothing_playing', async (t) => {
  const a = await setup(t);
  const [, t1] = a.tickets;
  assert.equal(a.store.lastPlayed(0), null, 'nothing played in this shard yet');
  await a.play(t1);
  const r = await a.cc('cc/en');
  assert.equal(r.status, 200, 'not 404 nothing_playing');
  assert.equal(r.body.t, t1);
  // Another visitor with no player request of their own still gets today's answer (nothing counted: 404).
  assert.equal((await a.cc('cc/en', OTHER)).status, 404, 'a client without a record: the shard\'s last counted play, here none');
});

test('#996: another visitor\'s player on an older ticket (a straggler, the captions test\'s seed 1016) does not move this client\'s answer, held or at once', async (t) => {
  const a = await setup(t);
  const [t0, t1, t2] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1); // this visitor's room picks ticket 1: held
  a.atOnce.add(IDS[0]);
  await (await a.play(t0, { headers: OTHER })).done; // a straggler's player asks ticket 0: answered at once and counted
  assert.equal(a.store.lastPlayed(0).n, t0, 'the straggler\'s play counted');
  assert.equal((await a.cc('cc?l=en')).body.t, t1, 'still about the held ticket');
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t0, 'the straggler\'s own client: its own player\'s ticket');
  await a.release(t1);
  assert.equal((await a.cc('cc?l=en')).body.t, t1, 'after the hold: the counted ticket');
  // A straggler whose own request is held (an older ticket not ready) moves nothing for this client either.
  await a.play(t2, { headers: OTHER });
  assert.equal((await a.cc('cc?l=en')).body.t, t1);
});

test('#996: a pick answered at once while an older hold is still in flight takes the answer; the older hold ending later does not take it back', async (t) => {
  const a = await setup(t);
  const [t0, t1] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1); // held
  a.atOnce.add(IDS[0]);
  await (await a.play(t0)).done; // this client's room picks ticket 0, answered at once
  assert.equal((await a.cc('cc/en')).body.t, t0);
  await a.release(t1); // the older hold ends later
  assert.equal((await a.cc('cc/en')).body.t, t0, 'not the older hold counted after it');
});

// Everything-is-OK#1029: a held play whose player has gone when the hold ends is not counted. Each test below fails on
// the code before the fix (staging c88c4d7: run against a copy of that src/server.js), which counted it.
test('#1029: a held play its player dropped (the room picked another video) is not counted when its hold ends: no markPlayed, no play line, no warm; lastPlayed and the captions stay on the newer video', async (t) => {
  const store = new Store({ path: ':memory:', shards: 2, pool: 50, pinHours: 24 });
  const a = await setup(t, { store });
  const [t0, t1, t2] = a.tickets;
  store.markPlayed(0, t0, IDS[0]);
  const first = await a.play(t1); // pick 1: held
  await first.drop(); // the room picks again: the player drops ticket 1's request, and the server sees it close
  const second = await a.play(t2); // pick 2: held
  const live = await second.end(); // 2's build is ready first: counted, as today
  assert.equal(live.event, 'play', 'the player still waiting is counted');
  assert.equal(a.store.lastPlayed(0).n, t2);
  const gone = await first.end(); // then the dropped 1's hold ends
  assert.equal(gone.event, 'play_gone', `the dropped hold is logged as gone, not as a play (got ${gone.event})`);
  assert.equal(gone.id, IDS[1]);
  assert.equal(gone.via, 'tunelio');
  assert.equal(gone.client, 'avpro');
  assert.ok(Number.isInteger(gone.held) && gone.held >= 0, 'held: the hold\'s ms');
  assert.equal(gone.pinned, undefined, 'not the pinned path');
  assert.equal(a.linesOf('play', t1).length, 0, 'no play line for the abandoned ticket');
  assert.equal(a.linesOf('play', t2).length, 1, 'the newer pick counted once');
  assert.equal(a.store.lastPlayed(0).n, t2, 'lastPlayed stays on the newer video (was ticket 1 before the fix)');
  assert.equal(a.store.lastPlayed(0).videoId, IDS[2]);
  assert.equal(a.warmed.includes(IDS[1]), false, 'the abandoned video\'s captions are not warmed');
  assert.equal(a.warmed.includes(IDS[2]), true);
  // The captions route: this client's own record names ticket 2 (#996), and so does lastPlayed now, so a visitor with no
  // record of their own (another address; a restart, which forgets the records) gets the newer video too.
  assert.equal((await a.cc('cc/en')).body.t, t2, 'this client');
  const other = await a.cc('cc/en', OTHER);
  assert.equal(other.body.t, t2, 'a client without a record: the newer video, not the abandoned one');
  assert.equal(other.body.tracks[0].code, IDS[2].slice(0, 2), 'its own list');
  const b = await setup(t, { store, tickets: a.tickets });
  assert.equal((await b.cc('cc?l=en')).body.t, t2, 'after a restart: the newer video');
});

test('#1029: a player that drops its held request and asks the same ticket again (VizVid\'s retry, 5.5 s after an error) is counted once, for the request it is still waiting on', async (t) => {
  const a = await setup(t);
  const [t0, t1] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  const first = await a.play(t1);
  await first.drop(); // the player's request fails on its side (its own error): the connection closes
  const retry = await a.play(t1); // the retry: a new request for the same ticket, held on the same build
  assert.equal(retry.held, true);
  // The build becomes ready: both holds end. The dropped one is not counted, the retry is.
  assert.equal((await first.end()).event, 'play_gone');
  assert.equal((await retry.end()).event, 'play');
  assert.equal(await retry.done, 302, 'the retry got its 302');
  assert.equal(a.linesOf('play', t1).length, 1, 'one play, not two (before the fix: two play lines for one viewing)');
  assert.equal(a.linesOf('play_gone', t1).length, 1);
  assert.equal(a.store.lastPlayed(0).n, t1);
  // The other order (the retry's hold ends first) counts once too.
  const third = await a.play(t1);
  await third.drop();
  const again = await a.play(t1);
  assert.equal((await again.end()).event, 'play');
  assert.equal((await third.end()).event, 'play_gone');
  assert.equal(a.linesOf('play', t1).length, 2, 'one more play for the second viewing');
});

test('#1029: with TICKET_PIN, a dropped hold answered from the pin another player set meanwhile is not counted; a pinned answer with no hold, and a live hold, are counted as before', async (t) => {
  const a = await setup(t, { ticketPin: true });
  const [t0, t1] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  const mine = await a.play(t1); // this visitor's player: held
  const theirs = await a.play(t1, { headers: OTHER }); // another visitor's player on the same ticket: held too
  await mine.drop();
  const live = await theirs.end(); // their hold ends first: counted, and its source becomes the ticket's pin
  assert.equal(live.event, 'play');
  assert.equal(live.pinned, undefined, 'the first answer sets the pin');
  assert.equal(await theirs.done, 302);
  const gone = await mine.end(); // mine ends after: the last check finds the pin (answerPin after a hold)
  assert.equal(gone.event, 'play_gone', `the pinned answer of a dropped hold is not counted (got ${gone.event})`);
  assert.equal(gone.pinned, true, 'logged as the pinned path');
  assert.equal(gone.via, 'tunelio');
  assert.equal(a.linesOf('play', t1).length, 1, 'one play: the visitor who was still waiting');
  // A later player of the ticket is answered from the pin at once, no hold: counted, exactly as before the fix.
  const late = await a.play(t1, { headers: B });
  assert.equal(late.held, false, 'answered at once from the pin');
  assert.equal(await late.done, 302);
  const plays = a.linesOf('play', t1);
  assert.equal(plays.length, 2, 'the pinned answer is counted');
  assert.equal(plays[1].pinned, true);
  assert.equal(plays[1].held, 0);
  assert.equal(a.linesOf('play_gone', t1).length, 1, 'still only the dropped one');
});

test('#996: the tablet\'s status asks set nothing; a ticket bound to another video by a later search falls back to the last counted play', async (t) => {
  const store = new Store({ path: ':memory:', shards: 2, pool: 4, pinHours: 24 });
  const a = await setup(t, { store });
  const [t0, t1, t2] = a.tickets; // 0, 1, 2 of a pool of 4
  store.markPlayed(0, t0, IDS[0]); // pinned: a later search skips it
  await a.play(t1);
  assert.equal((await a.cc('cc?l=en')).body.t, t1, 'about the held ticket');
  // The tablet asks ticket 2's status (a row selected): not a player, so the answer stays on ticket 1.
  const status = await fetch(`${a.url}/v1/0/${t2}`, { headers: { 'user-agent': TABLET } });
  assert.equal(status.status, 200, 'the tablet gets its JSON status');
  assert.equal((await a.cc('cc?l=en')).body.t, t1, 'still about ticket 1');
  // A later search binds tickets 3, 1, 2 again (0 is pinned): ticket 1 now names another video, so the record is not used.
  const again = store.allocate(0, ['ddddddddddd', 'eeeeeeeeeee', 'fffffffffff'].map((id) => ({ kind: 'video', data: { id, title: id, seconds: 600, live: false } })));
  assert.deepEqual(again, [3, 1, 2], 'ticket 1 bound again');
  const r = await a.cc('cc?l=en');
  assert.equal(r.body.t, t0, 'the record names a video ticket 1 no longer has: the last counted play');
  assert.deepEqual(a.asked.at(-1), ['tracks', IDS[0]]);
});

test('#996: the record keeps the daily client code, never the address (as the other per-visitor marks; routing.test.js scans kept() too)', async (t) => {
  const a = await setup(t);
  await a.play(a.tickets[1], { headers: OTHER });
  const kept = a.app.kept().playerAsked;
  assert.equal(kept.size, 1, 'one record, for that visitor');
  const text = JSON.stringify([...kept]);
  assert.equal(text.includes(OTHER['x-forwarded-for']), false, 'no raw address in it');
  assert.equal(text.includes('127.0.0.1'), false);
  assert.match([...kept.keys()][0], /^0:[A-Za-z0-9_-]{22}$/, '"shard:code", the daily 16-byte code');
});

// The record's life and who sets it (verifier-cap-s1's tests, 2026-11-23, brought in by service-cap2). Each was shown to
// fail on a variant of src/server.js that removes what it guards: the minute sweep (V5), the day check (V6), the cap (V7),
// the re-insert on each write, so the cap trims the client that asked least recently (V8), the record set before the
// restricted and too-long answers (V1b).

test('#996: the minute sweep drops a record at 3 h (kept at 2 h 59 m); after it the answer is the last counted play', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T12:00:00Z') }); // 06:00 in Chicago, far from the day's key change
  const a = await setup(t);
  const [t0, t1] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1, { headers: OTHER });
  assert.equal(a.app.kept().playerAsked.size, 1);
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t1);
  t.mock.timers.setTime(Date.parse('2026-11-15T14:59:00Z'));
  a.app.sweep();
  assert.equal(a.app.kept().playerAsked.size, 1, 'kept at 2 h 59 m');
  t.mock.timers.setTime(Date.parse('2026-11-15T15:00:00Z'));
  a.app.sweep();
  assert.equal(a.app.kept().playerAsked.size, 0, 'dropped at 3 h');
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t0, 'the last counted play again');
});

test('#996: the record goes at the day\'s key change (midnight in Chicago), well inside its 3 h; an ask after midnight finds none even before the sweep', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T05:50:00Z') }); // 23:50 in Chicago
  const a = await setup(t);
  const [t0, t1] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1, { headers: OTHER });
  assert.equal(a.app.kept().playerAsked.size, 1);
  t.mock.timers.setTime(Date.parse('2026-11-16T06:00:10Z')); // 00:00:10, a new key: the client's code changes
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t0, 'a new code has no record (a hold across midnight loses it)');
  assert.equal(a.app.kept().playerAsked.size, 1, 'not swept yet');
  a.app.sweep();
  assert.equal(a.app.kept().playerAsked.size, 0, 'the sweep drops it with the day\'s key');
});

test('#996: at most 5,000 records; the cap drops the client that asked least recently, not the first one ever written', async (t) => {
  const a = await setup(t);
  a.atOnce.add(IDS[1]);
  const t1 = a.tickets[1];
  const ip = (i) => ({ 'x-forwarded-for': `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` });
  const X = { 'x-forwarded-for': '10.255.255.254' };
  const Y = { 'x-forwarded-for': '10.255.255.253' };
  await (await a.play(t1, { headers: X })).done; // X first
  await (await a.play(t1, { headers: Y })).done; // then Y
  for (let i = 0; i < 4998; i++) await (await a.play(t1, { headers: ip(i) })).done; // 5,000 records
  assert.equal(a.app.kept().playerAsked.size, 5000);
  await (await a.play(t1, { headers: X })).done; // X asks again: now the most recent
  await (await a.play(t1, { headers: ip(4998) })).done; // the 5,001st client
  assert.equal(a.app.kept().playerAsked.size, 5000, 'capped');
  a.store.markPlayed(0, a.tickets[0], IDS[0]);
  assert.equal((await a.cc('cc?l=en', Y)).body.t, a.tickets[0], 'Y, the least recent, was dropped: the last counted play');
  assert.equal((await a.cc('cc?l=en', X)).body.t, t1, 'X, written first but asked again, is kept');
  assert.equal((await a.cc('cc?l=en', ip(4998))).body.t, t1, 'the newest is kept');
});

test('#996: a restricted ticket or one over the length cap keeps the client\'s previous record (the world asks no captions for it, #343)', async (t) => {
  const a = await setup(t, { restricted: new Set([IDS[2]]) });
  const [t0, t1, t2] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1, { headers: OTHER });
  await (await a.play(t2, { headers: OTHER })).done; // restricted: answered at once, no hold
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t1, 'restricted: still about ticket 1');
  const [long] = a.store.allocate(0, [{ kind: 'video', data: { id: 'eeeeeeeeeee', title: 'e', seconds: 13 * 3600, live: false } }]);
  await (await a.play(long, { headers: OTHER })).done; // over VIDEO_MAX_HOURS (12 by default): too_long
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t1, 'too long: still about ticket 1');
});

test('#996: every player kind sets the record: VRChat\'s resolver alone on a plain ticket, and the Quest\'s player on a .m3u8 ticket', async (t) => {
  const a = await setup(t);
  const [t0, t1, t2] = a.tickets;
  a.store.markPlayed(0, t0, IDS[0]);
  await a.play(t1, { headers: OTHER, ua: RESOLVER });
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t1, 'the resolver');
  await a.play(t2, { headers: B, ua: QUEST, path: `${t2}.m3u8` });
  assert.equal((await a.cc('cc?l=en', B)).body.t, t2, 'a .m3u8 ticket, by its number');
});

test('#996: the record is per client and per shard: one address in two rooms of a shard shares it (documented), another address does not, nor another shard, nor a string loader on another address', async (t) => {
  const a = await setup(t);
  const [t0, t1, t2] = a.tickets;
  const s1 = a.ticketsOf(1);
  a.store.markPlayed(0, t0, IDS[0]);
  a.store.markPlayed(1, s1[0], IDS[0]);
  await a.play(t1, { headers: OTHER }); // room X's player
  await a.play(t2, { headers: OTHER }); // room Y's player, the same address (two rooms of one shard cross: service-cap1's notes d)
  assert.equal((await a.cc('cc?l=en', OTHER)).body.t, t2, 'one address, one record: the latest');
  await a.play(t1, { headers: B });
  assert.equal((await a.cc('cc?l=en', B)).body.t, t1, 'another address: its own');
  assert.equal((await a.cc('cc?l=en', { 'x-forwarded-for': '192.0.2.44' })).body.t, t0, 'a string loader on another address (a split): the last counted play');
  assert.equal((await a.cc('cc?l=en', OTHER, 1)).body.t, s1[0], 'shard 1 does not use shard 0\'s record');
});
