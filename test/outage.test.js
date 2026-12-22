// Everything-is-OK#1165: Tunelio's down state (src/outage.js), what feeds it, the outage probe, and what a play, a status
// read and home's limits do while it is down. Offline: a fake Tunelio, a fake home worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { Relay } from '../src/relay.js';
import { Home } from '../src/home.js';
import { Playback } from '../src/playback.js';
import { TunelioProbe } from '../src/probe.js';
import { TunelioOutage, createFailure } from '../src/outage.js';
import { makeAlert } from '../src/alert.js';
import { createWorker } from '../relay/worker.js';
import { config as base } from '../src/config.js';
import { codecFetch } from './remote-fakes.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await sleep(10); } assert.fail(`never: ${what}`); };
const err = (status, code = 'x') => Object.assign(new Error(code), { status, code });
const TIMEOUT = err(0, 'timeout');
const made = (id, quality = '720p') => ({ url: `https://tunelio.dev/t?id=${id}&q=${quality}`, expires: 9e9, quality, fileSize: 50e6 });

// ---- the state ----

test('#1165 state: which /create errors count as Tunelio failing', () => {
  for (const e of [TIMEOUT, err(0, 'network'), err(500), err(503), err(524)]) assert.equal(createFailure(e), true, `${e.status} ${e.code}`);
  for (const e of [err(400), err(401), err(402), err(404), err(413), err(429), err(200, 'bad_response'), new Error('allowance'),
    err(500, 'Sign in to confirm your age')]) assert.equal(createFailure(e), false, `${e.status} ${e.message}`);
});

test('#1165 state: two failures in a row on two videos are down; the same video twice, an answer between, or a 4xx are not', () => {
  const o = new TunelioOutage();
  o.failed('a', TIMEOUT); assert.deepEqual([o.down, o.suspect], [false, true]);
  o.failed('a', TIMEOUT); assert.equal(o.down, false, 'one video twice');
  o.answered(); assert.equal(o.suspect, false, 'an answer ends the streak');
  o.failed('b', err(503)); assert.equal(o.down, false, 'the first again');
  o.failed('c', err(404)); assert.equal(o.down, false, 'a refusal of the video is neutral');
  o.failed('c', err(500)); assert.equal(o.down, true, 'a 503 then a 500');
});

test('#1165 state: two files in a row clear it; one then a failure, one then no file, or one video twice do not', () => {
  const o = new TunelioOutage();
  o.failed('a', TIMEOUT); o.failed('b', TIMEOUT);
  o.answered(); assert.equal(o.down, true, '/create answering is not enough');
  o.worked('c'); o.failed('d', TIMEOUT); o.worked('e'); assert.equal(o.down, true, 'a failure starts it over');
  o.noFile(); o.worked('f'); assert.equal(o.down, true, 'so does a file that never came');
  o.worked('f'); assert.equal(o.down, true, 'one video twice');
  o.worked('g'); assert.equal(o.down, false);
  o.failed('h', TIMEOUT); assert.equal(o.down, false, 'counted from nothing again');
});

test('#1165 alerts: one down and one back message per outage, however long, and again for the next one within the hour', () => {
  const kinds = [];
  let t = 0;
  const now = () => t;
  const o = new TunelioOutage({ now, alert: makeAlert({ now, log: (l) => { if (l.event === 'alert') kinds.push(l.kind); } }) });
  const outage = () => {
    for (let i = 0; i < 200; i++) { o.failed(`v${i}`, TIMEOUT); t += 60_000; }
    o.worked('x'); o.failed('y', TIMEOUT); o.worked('x'); o.worked('y');
  };
  outage();
  assert.deepEqual(kinds, ['tunelio_down', 'tunelio_down_ok']);
  outage();
  assert.deepEqual(kinds, ['tunelio_down', 'tunelio_down_ok', 'tunelio_down', 'tunelio_down_ok']);
});

// ---- fed by visitors' builds and the probe ----

function player({ create, file = async () => ({ ok: true }) }) {
  const alerts = [];
  const outage = new TunelioOutage({ alert: makeAlert({ log: (l) => { if (l.event === 'alert') alerts.push(l.kind); } }) });
  const playback = new Playback({ tunelio: { enabled: true, create }, probe: file, alert: outage.alert, outage });
  return { outage, playback, alerts, play: (id) => playback.location({ id, seconds: 600 }) };
}
const probeOf = (outage, create, over = {}) => new TunelioProbe({ tunelio: { create }, outage, random: () => 0, downMs: 20, downFirstMs: 5,
  search: async () => ({ videos: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].map((id) => ({ id, seconds: 1200 })) }),
  fetcher: async () => new Response('x', { status: 206 }), ...over });

test('#1165: a visitor\'s build and then the probe failing are two in a row; a visitor\'s two builds that work clear it', async () => {
  let fail = TIMEOUT;
  const create = async (id, q) => { if (fail) throw fail; return made(id, q); };
  const s = player({ create });
  assert.equal((await s.play('a')).reason, 'tunelio_failed');
  assert.deepEqual([s.outage.down, s.alerts.length], [false, 0], 'one failure: no alert');
  fail = err(503);
  await probeOf(s.outage, create).runOnce();
  assert.equal(s.outage.down, true, 'the hourly probe counts too');
  fail = null;
  await s.play('b'); assert.equal(s.outage.down, true);
  await s.play('c'); assert.equal(s.outage.down, false);
  assert.deepEqual(s.alerts, ['tunelio_down', 'tunelio_down_ok']);
});

test('#1165: a /create that answers and a file that ends in a 524 neither set it down nor help clear it', async () => {
  let fail = null, status = 524;
  const s = player({ create: async (id, q) => { if (fail) throw fail; return made(id, q); }, file: async () => ({ ok: status === 206, status }) });
  await s.play('a'); await s.play('b'); await s.play('c');
  assert.equal(s.outage.suspect, false);
  fail = TIMEOUT; await s.play('d'); await s.play('e');
  assert.equal(s.outage.down, true);
  fail = null; await s.play('f'); await s.play('g');
  assert.equal(s.outage.down, true, 'no first byte, no success');
});

test('#1165 probe: starts after ONE failure, on another video, and its own failure sets down; every downMs until two files came', async () => {
  const outage = new TunelioOutage();
  const asked = [];
  let fail = true, searches = 0;
  const probe = probeOf(outage, async (id, q) => { asked.push([id, q]); if (fail) throw TIMEOUT; return made(id, q); }, { busy: () => 3 });
  const search = probe.search; probe.search = async (...a) => { searches++; return search(...a); };
  outage.onSuspect = () => probe.watch();
  outage.failed('p2', TIMEOUT); // a visitor's video, and the next one the probe would take
  await until(() => outage.down, 'down by the probe alone');
  assert.notEqual(asked[0][0], 'p2');
  assert.equal(asked[0][1], '360p');
  await until(() => asked.length >= 4, 'it keeps asking, also while visitors play (busy)');
  assert.equal(outage.down, true);
  assert.equal(searches, 1, 'one search for the whole outage');
  fail = false;
  await until(() => !outage.down, 'back');
  const n = asked.length;
  await sleep(80);
  assert.equal(asked.length, n, 'no probe once it is back');
  assert.equal(probe.downTimer, null);
});

test('#1165 probe: one failure and a probe that is answered cost one small build, and it stays up', async () => {
  const outage = new TunelioOutage();
  const asked = [];
  const probe = probeOf(outage, async (id, q) => { asked.push(id); return made(id, q); });
  outage.onSuspect = () => probe.watch();
  outage.failed('a', TIMEOUT);
  await until(() => !outage.suspect, 'the streak ends');
  await sleep(80);
  assert.deepEqual([outage.down, asked.length], [false, 1]);
});

test('#1165 probe: stop() ends it, 0 turns it off, and no worker and no list means no probe and at most one search in 10 min', async () => {
  const run = async (over, act = () => {}) => {
    const outage = new TunelioOutage();
    let asked = 0;
    const probe = probeOf(outage, async () => { asked++; throw TIMEOUT; }, over);
    outage.onSuspect = () => probe.watch();
    outage.failed('a', TIMEOUT); act(probe);
    await sleep(100);
    probe.stop();
    return asked;
  };
  assert.equal(await run({}, (p) => p.stop()), 0);
  assert.equal(await run({ downMs: 0 }), 0);
  let searches = 0;
  assert.equal(await run({ search: async () => { searches++; return null; } }), 0);
  assert.equal(searches, 1);
});

// ---- home's limits ----

test('#1165 limits: 25 % looser only while told so; builds rounded down, the gap shorter, 0 stays off, the rest unchanged', (t) => {
  let now = 1_000_000, percent = 0;
  // Each its own folder: the day's count is kept there.
  const folder = () => { const dir = mkdtempSync(join(tmpdir(), 'outage-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
  const relay = { enabled: true, capable: () => ['home'], run: () => new Promise(() => {}) };
  const make = (o) => new Home({ relay, dir: folder(), enabled: true, now: () => now, looserPercent: () => percent, ...o });
  const prod = make({ dailyBuilds: 60, dailyMb: 120_000, hourBuilds: 8, hourMb: 15_000, startGapMs: 45_000 });
  const before = prod.state();
  assert.deepEqual(prod.limits(), { dailyBuilds: 60, dailyMb: 120_000, hourBuilds: 8, hourMb: 15_000, startGapMs: 45_000 });
  percent = 25;
  assert.deepEqual(prod.limits(), { dailyBuilds: 75, dailyMb: 150_000, hourBuilds: 10, hourMb: 18_750, startGapMs: 36_000 });
  const st = prod.state();
  assert.deepEqual([st.cap.builds, st.cap.mb, st.hour.capBuilds, st.hour.capMb, st.startGapS, st.looserPercent], [75, 150_000, 10, 18_750, 36, 25], '/ops/state shows those in force');
  assert.equal(st.cap.storedGb, before.cap.storedGb);
  assert.deepEqual(make({ hourBuilds: 0, hourMb: 0, startGapMs: 0 }).limits().hourBuilds, 0);

  // Enforced: 4 builds an hour are 5, 45 s are 36 s, and both are back afterwards.
  const home = make({ dailyBuilds: 100, dailyMb: 1e9, hourBuilds: 4, startGapMs: 45_000 });
  const start = (i) => home.start({ id: `video-${i}`, seconds: 60 }, '720p');
  percent = 0;
  for (let i = 0; i < 4; i++) { const s = start(i); assert.ok(s, `build ${i}`); home.giveUp(s); now += 45_000; }
  assert.equal(home.limit(), 'hour');
  percent = 25;
  assert.equal(home.limit(), null, 'a fifth');
  assert.ok(start(4));
  now += 35_000; assert.equal(home.limit(), 'hour', 'and no sixth');
  percent = 0;
  const gap = make({ dailyBuilds: 100, dailyMb: 1e9, startGapMs: 45_000 });
  gap.start({ id: 'gap', seconds: 60 }, '720p');
  now += 40_000;
  assert.equal(gap.limit(), 'gap');
  percent = 25; assert.equal(gap.limit(), null);
  percent = 0; assert.equal(gap.limit(), 'gap');
  const mb = make({ dailyBuilds: 1, dailyMb: 1e9, hourMb: 1000 }); // 1000 s at 1080p is 570 MB
  mb.start({ id: 'mb', seconds: 1000 }, '1080p');
  assert.deepEqual([mb.blocks({ id: 'mb2', seconds: 1000 }, '1080p'), mb.capped()], ['hour', true]);
  percent = 25; assert.equal(mb.blocks({ id: 'mb2', seconds: 1000 }, '1080p'), null);
  percent = 100; assert.equal(mb.capped(), false);
});

// ---- plays, through the real server ----

const PC = 'NSPlayer/12.00.26100 WMFSDK/12.00';
const RESOLVER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'; // a PC's and a Quest's
const QUEST = 'AVProMobileVideo/2026.3.3p2 (Linux;Android 14) ExoPlayer';
const TABLET = 'UnityPlayer/2022.3 (UnityWebRequest/1.0)';
const HOME = /\/home\/[a-f0-9]{18}\/index\.m3u8$/;
const YT = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';

async function world(t, { config: c = {}, media = async () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'outage-'));
  const config = { ...base, shards: 2, pool: 50, relayToken: 'tok', homeRelay: true, homeAndroid: true, homeAndroidGrowing: true, homeReadyMs: 5000, homeStartGapMs: 0,
    homeHourBuilds: 0, homeHourMb: 0, adaptiveHls: true, ticketPin: true, dbPath: join(dir, 'tickets.db'), publicUrl: 'http://pub', metricsPath: '', ...c };
  const store = new Store({ path: ':memory:', shards: 2, pool: 50, pinHours: 24 });
  const relay = new Relay({ token: 'tok', pollMs: 200 });
  const creates = [], logs = [];
  const tun = { fail: null };
  const tunelio = { enabled: true, credits: 1e6, async create(id, q) { creates.push([id, q]); if (tun.fail) throw tun.fail; return made(id, q); } };
  const playback = new Playback({ tunelio, quality: config.tunelioQuality, probe: async () => ({ ok: true }) });
  const app = createApp({ adaptiveFetch: codecFetch(), config, store, relay, tunelio, playback, captions: { async get() { return {}; } }, log: (l) => logs.push(JSON.parse(l)) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const jobs = [];
  const worker = createWorker({ url, token: 'tok', name: 'home', polls: 1, caps: ['media'], log: () => {}, txBytes: () => null,
    media: async (job) => {
      jobs.push(job.quality);
      await media(job);
      const put = (f, body) => fetch(`${url}/relay/media/${job.token}/${f}`, { method: 'PUT', headers: { authorization: 'Bearer tok' }, body });
      await put('seg0.ts', 'ts0');
      await put('index.m3u8', '#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
      return { ready: true, segments: 1, done: Promise.resolve() };
    } });
  worker.start();
  t.after(() => { worker.stop(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  await until(() => relay.capable('media').length, 'the home worker online');
  const [n] = store.allocate(0, [{ kind: 'video', data: { id: 'aaaaaaaaaaa', title: 'T', seconds: 600, live: false } }]);
  const get = (ua, ext = '', ip = '203.0.113.1') => fetch(`${url}/v1/0/${n}${ext}`, { redirect: 'manual', headers: { 'user-agent': ua, 'x-forwarded-for': ip } });
  const w = { app, get, creates, logs, jobs, tun, playback, outage: app.outage,
    where: async (...a) => (await get(...a)).headers.get('location'),
    status: async (ext = '') => (await get(TABLET, ext)).json(),
    down() { tun.fail = TIMEOUT; app.outage.failed('v1', TIMEOUT); app.outage.failed('v2', TIMEOUT); assert.equal(app.outage.down, true); },
    up() { tun.fail = null; app.outage.worked('v1'); app.outage.worked('v2'); assert.equal(app.outage.down, false); } };
  return w;
}

test('#1165 play: down long past TUNELIO_SUSPECT_SECONDS (no timeout remembered), a PC and a Quest go home at once, with no /create', async (t) => {
  for (const [ua, ext] of [[PC, ''], [QUEST, '.m3u8']]) {
    const w = await world(t);
    w.down();
    assert.match(await w.where(ua, ext), HOME, ua);
    assert.deepEqual([w.creates.length, w.jobs.length], [0, 1]);
    assert.equal(w.logs.find((l) => l.event === 'build_route')?.why, 'tunelio_slow');
  }
});

test('#1165 play: a Tunelio build that is ready is used while down, by a PC, its resolver and a Quest; no home build, no /create', async (t) => {
  for (const [ua, ext] of [[PC, ''], [QUEST, '.m3u8']]) {
    const w = await world(t);
    assert.ok(!HOME.test(await w.where(ua, ext)));
    const n = w.creates.length;
    w.down();
    assert.ok(!HOME.test(await w.where(ua, ext)), ua);
    assert.equal((await w.status(ext)).state, 'ready');
    if (!ext) assert.equal((await w.get(RESOLVER)).status, 302, 'the resolver gets the file');
    assert.deepEqual([w.creates.length, w.jobs.length], [n, 0]);
  }
});

test('#1165 play: the same with no pin and with the video\'s plan forgotten', async (t) => {
  const w = await world(t, { config: { ticketPin: false } });
  const first = await w.where(PC);
  w.app.kept().adaptive.plans.clear();
  const n = w.creates.length;
  w.down();
  assert.equal(await w.where(PC), first);
  assert.deepEqual([w.creates.length, w.jobs.length], [n, 0]);
});

test('#1165 play: a long video with a ready build goes home while down, as it does with Tunelio up', async (t) => {
  const w = await world(t, { config: { homeLongMinutes: 5 } }); // the test video is 10 min
  await w.playback.location({ id: 'aaaaaaaaaaa', seconds: 600 }, { quality: '720p' });
  w.down();
  assert.match(await w.where(PC), HOME);
  assert.equal(w.logs.find((l) => l.event === 'build_route' && l.via === 'home')?.why, 'long');
});

test('#1165 play: home full while down: one /create, then youtube.com; home\'s failure does not loop on /create', async (t) => {
  const w = await world(t, { config: { homeDailyBuilds: 0 } });
  w.down();
  assert.equal(await w.where(PC), YT);
  assert.equal(w.creates.length, 1, 'the plan asks for no size of its own');
  assert.equal(await w.where(PC), YT);
  assert.equal(w.creates.length, 1, 'the failure is remembered');
});

test('#1165 resolver: its own /create fails (not down yet) and home has room: sent on, and the player gets home, not youtube.com', async (t) => {
  const w = await world(t, { config: { adaptiveHls: false } });
  w.tun.fail = TIMEOUT;
  const r = await w.get(RESOLVER);
  assert.equal(r.status, 200, 'not a 302 to youtube.com');
  assert.match(await r.text(), /being prepared/);
  assert.equal(w.logs.find((l) => l.event === 'play_defer')?.reason, 'tunelio_failed');
  assert.equal(w.jobs.length, 0, 'the resolver itself starts nothing');
  assert.match(await w.where(PC), HOME);
});

test('#1165 resolver: its own /create fails and home is full: youtube.com, as before', async (t) => {
  const w = await world(t, { config: { adaptiveHls: false, homeDailyBuilds: 0 } });
  w.tun.fail = TIMEOUT;
  assert.equal(await w.where(RESOLVER), YT);
});

test('#1165 Quest on a plain ticket while down: its player gets youtube.com, which it can\'t open; its resolver then gets it too, for 30 s', async (t) => {
  const w = await world(t);
  w.down();
  assert.equal((await w.get(RESOLVER, '', '198.51.100.7')).status, 200, 'sent on: it looks like a PC\'s');
  assert.equal(await w.where(QUEST, '', '198.51.100.7'), YT);
  assert.equal(await w.where(RESOLVER, '', '198.51.100.7'), YT, 'the retry: the resolver resolves the watch link');
  assert.equal((await w.get(RESOLVER, '', '203.0.113.1')).status, 200, 'another address is still sent on to home');
  assert.equal(w.jobs.length, 0);
  for (const m of w.app.kept().pcYoutube.values()) assert.ok(m.until - Date.now() <= 30_000 && m.until > Date.now());
  for (const m of w.app.kept().pcYoutube.values()) m.until = Date.now() - 1;
  assert.equal((await w.get(RESOLVER, '', '198.51.100.7')).status, 200, 'the mark lapsed');
});

// The known limit: the mark is per ticket and client address, and a PC's resolver sends what a Quest's does. Skipping it
// when home has a session would spare this PC and leave the household's Quest going round with no picture: worse than 360p.
test('#1165 a PC and a Quest behind one address: within the 30 s the PC\'s resolver gets youtube.com too, so that load is 360p (known limit); a player\'s ask still gets home and clears the mark', async (t) => {
  for (const pcFirst of [true, false]) {
    const w = await world(t);
    w.down();
    if (pcFirst) assert.match(await w.where(PC), HOME);
    assert.equal(await w.where(QUEST), YT);
    assert.equal(await w.where(RESOLVER), YT, 'known limit');
    assert.match(await w.where(PC), HOME, 'a PC\'s player is never moved off home');
    assert.equal(w.jobs.length, 1);
    if (!pcFirst) assert.equal((await w.get(RESOLVER)).status, 200, 'sent on to home again');
  }
});

// ---- the tablet's status ----

test('#1165 status: while down a read starts no home build and no /create, and names the plan the play will have; the play starts it', async (t) => {
  for (const [ua, ext] of [[PC, ''], [QUEST, '.m3u8']]) {
    const w = await world(t);
    w.down();
    for (let i = 0; i < 3; i++) {
      const s = await w.status(ext);
      assert.deepEqual([s.state, s.plan, s.quality, s.title], ['idle', 'home', '1080p', 'T']);
    }
    assert.deepEqual([w.creates.length, w.jobs.length], [0, 0]);
    assert.match(await w.where(ua, ext), HOME);
    assert.equal(w.jobs.length, 1);
  }
});

test('#1165 status: while down a home session that is there is reported as today, building and ready', async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const w = await world(t, { media: () => held });
  w.down();
  const play = w.where(PC);
  await until(() => w.jobs.length, 'the play\'s home build');
  const building = await w.status();
  assert.deepEqual([building.state, building.plan, building.quality], ['building', 'home', '1080p']);
  assert.ok(building.progress >= 0 && building.eta > 0);
  release();
  assert.match(await play, HOME);
  assert.deepEqual([(await w.status()).state, (await w.status()).plan], ['ready', 'home']);
  assert.equal(w.jobs.length, 1);
});

test('#1165 status: once Tunelio is back a read warms the Tunelio build again, and a play uses it', async (t) => {
  const w = await world(t);
  w.down();
  await w.status();
  w.up();
  assert.match((await w.status()).state, /^(building|ready)$/);
  assert.ok(w.creates.length > 0);
  assert.match(await w.where(PC), /tunelio\.dev|\/hls\//);
  assert.equal(w.jobs.length, 0);
});

test('#1165 status: a timeout that is not an outage still lets a read start the home build, as before', async (t) => {
  const w = await world(t);
  w.app.outage.failed('v1', TIMEOUT);
  w.playback.tunelio.timedOutAt = Date.now();
  assert.equal((await w.status()).plan, 'home');
  await until(() => w.jobs.length === 1, 'the read\'s home build');
});

// ---- the wiring ----

test('#1165 wiring: the server\'s own state feeds from its Playback, loosens home while down and shows in /ops/state', async (t) => {
  const w = await world(t, { config: { statsToken: 's', homeHourBuilds: 8, homeDailyBuilds: 60 } });
  const caps = () => { const s = w.app.home.state(); return [s.cap.builds, s.hour.capBuilds, s.looserPercent]; };
  assert.deepEqual(caps(), [60, 8, 0]);
  w.tun.fail = TIMEOUT;
  await w.playback.location({ id: 'bbbbbbbbbbb', seconds: 600 });
  await w.playback.location({ id: 'ccccccccccc', seconds: 600 });
  assert.equal(w.outage.down, true);
  assert.deepEqual(caps(), [75, 10, 25]);
  assert.equal(w.logs.filter((l) => l.event === 'alert' && l.kind === 'tunelio_down').length, 1);
  w.up();
  assert.deepEqual(caps(), [60, 8, 0]);
});

test('#1165 wiring: the probe is made for outages with TUNELIO_PROBE_MINUTES=0 too, and a failure starts it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'outage-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (c) => createApp({ config: { ...base, dbPath: join(dir, 't.db'), metricsPath: '', tunelioKey: 'k', slotRefillsPerDay: 0, tunelioProbeMinutes: 0, ...c },
    store: new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 }), tunelio: { enabled: true }, captions: {}, log: () => {} });
  const app = make({});
  assert.equal(app.probe.timer, null, 'no hourly run');
  app.outage.failed('a', TIMEOUT);
  assert.ok(app.probe.downTimer);
  app.probe.stop();
  assert.equal(app.probe.downTimer, null);
  assert.equal(make({ tunelioDownProbeMs: 0 }).probe, undefined);
});
