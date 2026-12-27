import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Tunelio } from '../src/tunelio.js';
import { Playback, clientKind, isAndroidPlayer, playPlatform } from '../src/playback.js';
import { TunelioCaptions, orderTracks, pickTrack, displayName } from '../src/transcripts.js';
import { makeAlert } from '../src/alert.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/server.js';
import { videoMaxSeconds, config as base } from '../src/config.js';
import { codecFetch } from './remote-fakes.js';

const respond = (status, body, credits) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...(credits != null ? { 'x-credits-remaining': String(credits) } : {}) } });

test('Tunelio client: create, transcript, credits, errors', async () => {
  const seen = [];
  const t = new Tunelio({ key: 'tnl_x', fetcher: async (url, opts) => {
    seen.push([url, opts.headers.authorization]);
    if (url.includes('/create')) return respond(200, { url: 'https://tunelio.dev/tunnel?id=a&exp=1&sig=b', expires: 1000, quality: '720p', file_size: 5, status: 'ok' }, 90);
    if (url.includes('nope')) return respond(404, { error: 'not_found', message: 'gone' });
    return respond(200, { language: 'ja', type: 'manual', is_generated: false,
      available_languages: [{ code: 'en', is_generated: true, type: 'auto' }, { code: 'ja', is_generated: false, type: 'manual' }],
      segments: [{ start: 1.234, duration: 2, text: ' hi \n there ' }, { start: 3, duration: 1, text: '  ' }], status: 'ok' }, 84);
  } });
  const c = await t.create('AbCdEfGhIjK', '1080p');
  assert.equal(c.expires, 1000);
  assert.ok(seen[0][0].includes('quality=1080p'));
  assert.equal(seen[0][1], 'Bearer tnl_x');
  assert.equal(t.credits, 90);
  const tr = await t.transcript('AbCdEfGhIjK', 'ja');
  assert.deepEqual(tr.lines, [[1.23, 2, 'hi\nthere']]);
  assert.deepEqual(tr.tracks.map((x) => [x.code, x.auto]), [['en', true], ['ja', false]]);
  assert.equal(t.credits, 84);
  await assert.rejects(t.transcript('nope', 'en'), (e) => e.status === 404 && e.code === 'not_found');
  await assert.rejects(new Tunelio({ key: '' }).create('x', '720p'), (e) => e.code === 'no_key');
});

function fakeTunelio({ fail = null, expires = 1_000_000, mb = {} } = {}) {
  const calls = [];
  return { calls, enabled: true, async create(id, q) {
    calls.push([id, q]);
    await new Promise((r) => setTimeout(r, 5));
    if (fail) { const e = new Error('x'); e.status = fail; throw e; }
    return { url: `https://tunelio.dev/tunnel?id=${id}&q=${q}`, expires, quality: q, fileSize: (mb[`${id}:${q}`] ?? mb[id] ?? 0) * 1e6 };
  } };
}

test('Playback: huge files are made again at 720p, and served as HLS above the progressive limit', async () => {
  const tunelio = fakeTunelio({ expires: Math.floor(Date.now() / 1000) + 3600, mb: { 'big:1080p': 3500, 'big:720p': 1700, 'huge:1080p': 9000, 'huge:720p': 6200, small: 200 } });
  const p = new Playback({ tunelio });
  assert.equal((await p.location({ id: 'small', seconds: 600 })).location, 'https://tunelio.dev/tunnel?id=small&q=1080p&progressive=1');
  assert.equal((await p.location({ id: 'big', seconds: 3600 })).location, 'https://tunelio.dev/tunnel?id=big&q=720p&progressive=1');
  assert.equal((await p.location({ id: 'huge', seconds: 3600 })).location, 'https://tunelio.dev/tunnel?id=huge&q=720p&hls=1');
  assert.deepEqual(tunelio.calls.map((c) => c.join(':')), ['small:1080p', 'big:1080p', 'big:720p', 'huge:1080p', 'huge:720p']);
  const st = p.status({ id: 'big', seconds: 3600 });
  assert.deepEqual([st.state, st.quality, st.mb], ['ready', '720p', 1700]);
});

test('Playback: live goes to YouTube, videos to a shared cached tunnel link', async () => {
  let now = 0;
  const tunelio = fakeTunelio({ expires: 3600 });
  const p = new Playback({ tunelio, now: () => now, progressiveMaxSeconds: 600 });
  assert.deepEqual(await p.location({ id: 'LIVE0000000', live: true }), { location: 'https://www.youtube.com/watch?v=LIVE0000000', via: 'youtube', reason: 'live', ready: true });
  const [a, b] = await Promise.all([p.location({ id: 'v1', seconds: 60 }), p.location({ id: 'v1', seconds: 60 })]);
  assert.equal(a.location, 'https://tunelio.dev/tunnel?id=v1&q=1080p&progressive=1');
  assert.equal(b.location, a.location);
  await p.location({ id: 'v1', seconds: 60 });
  assert.equal(tunelio.calls.length, 1, 'six viewers and replays share one paid call');
  assert.equal((await p.location({ id: 'long', seconds: 4000 })).location, 'https://tunelio.dev/tunnel?id=long&q=1080p&hls=1');
  now = (3600 - 10 * 60) * 1000; // within the 20-minute margin before expiry
  await p.location({ id: 'v1', seconds: 60 });
  assert.equal(tunelio.calls.filter((c) => c[0] === 'v1').length, 2, 'renewed before the link expires');
});

test('Playback: a refused progressive build uses HLS', async () => {
  const probed = [];
  const p = new Playback({ tunelio: fakeTunelio(), probe: async (u) => { probed.push(u); return u.includes('progressive') ? { ok: false, refused: true } : { ok: true, refused: false }; } });
  assert.ok((await p.location({ id: 'big', seconds: 60 })).location.endsWith('&hls=1'));
  assert.equal(probed.length, 2, 'progressive probed, refused, then HLS');
});

test('Playback: long and large videos stay progressive (Tunelio streams them since 2026-10-25); only the very largest go HLS', async () => {
  const p = new Playback({ tunelio: fakeTunelio({ mb: { long: 3800, huge: 6500 } }), maxMbForQuality: 1e6 });
  assert.ok((await p.location({ id: 'long', seconds: 3.3 * 3600 })).location.endsWith('&progressive=1'), 'a 3.3 h, 3.8 GB file');
  assert.ok((await p.location({ id: 'huge', seconds: 3600 })).location.endsWith('&hls=1'), 'over 6000 MB');
  assert.ok((await p.location({ id: 'day', seconds: 13 * 3600 })).location.endsWith('&hls=1'), 'over 12 h');
});

test('Playback: a progressive 503 is asked again on the same link (joins the running build, no new /create); HLS is not', async () => {
  const tunelio = fakeTunelio();
  const logs = [];
  let answers = [{ ok: false, refused: false, status: 503 }, { ok: true, refused: false, status: 206 }];
  const probed = [];
  const p = new Playback({ tunelio, log: (o) => logs.push(o), probe: async (u) => { probed.push(u); return answers.shift(); } });
  const r = await p.location({ id: 'slow', seconds: 4 * 3600 });
  assert.deepEqual([r.via, r.location], ['tunelio', 'https://tunelio.dev/tunnel?id=slow&q=1080p&progressive=1']);
  assert.deepEqual(probed, [r.location, r.location], 'the same link twice');
  assert.equal(tunelio.calls.length, 1, 'one paid /create');
  assert.deepEqual(logs.filter((o) => o.event === 'build_retry').map((o) => [o.attempt, o.status]), [[1, 503]]);
  // Still 503 after the retries: the build fails as before (the play falls back), after 1 + 2 tries.
  answers = Array.from({ length: 5 }, () => ({ ok: false, refused: false, status: 503 }));
  probed.length = 0;
  assert.equal((await p.location({ id: 'stuck', seconds: 60 })).reason, 'build_failed');
  assert.equal(probed.length, 3);
  // An HLS 524 is not retried: Tunelio discards a cut-off HLS build.
  answers = [{ ok: false, refused: false, status: 524 }, { ok: true, refused: false, status: 200 }];
  probed.length = 0;
  assert.equal((await p.location({ id: 'hls', seconds: 60 }, { hls: true })).reason, 'build_failed');
  assert.equal(probed.length, 1);
});

test('Playback: status, warm, hold cap and learned ETA', async () => {
  let now = 0;
  let release;
  const probe = () => new Promise((r) => { release = () => r({ ok: true, refused: false }); });
  const builds = [];
  const p = new Playback({ tunelio: fakeTunelio({ expires: 3600, mb: { warm1: 900 } }), now: () => now, probe, onBuild: (b) => builds.push(b) });
  // A tablet warms the video: the build starts, the answer never waits.
  const st = p.status({ id: 'warm1', seconds: 1200 });
  assert.equal(st.state, 'building');
  assert.ok(st.eta >= 2 && st.progress >= 0 && st.progress < 1);
  // The resolver asks while it builds: held for the cap, then told it is not ready.
  const t0 = Date.now();
  const r = await p.location({ id: 'warm1', seconds: 1200 }, { holdMs: 30 });
  assert.equal(r.ready, false);
  assert.ok(Date.now() - t0 < 500);
  // The build finishes: everyone waiting is released with the link, the status says ready, the build is reported.
  now = 20_000;
  const wait = p.location({ id: 'warm1', seconds: 1200 }, { holdMs: 10_000 });
  release();
  const done = await wait;
  assert.deepEqual([done.ready, done.via, done.location], [true, 'tunelio', 'https://tunelio.dev/tunnel?id=warm1&q=1080p&progressive=1']);
  assert.equal(p.status({ id: 'warm1', seconds: 1200 }).state, 'ready');
  assert.deepEqual(builds.map((b) => [b.id, b.format, b.ok, b.buildMs]), [['warm1', 'progressive', true, 20_000]]);
  assert.ok(p.fixed.progressive !== 2 || p.rate.progressive !== 0.017, 'the ETA model learned from the build');
  // Live and disabled answers carry a state the tablet can show, and cost nothing.
  assert.equal(p.status({ id: 'LIVE', live: true }).state, 'live');
  assert.equal(new Playback({ tunelio: { enabled: false } }).status({ id: 'x' }).state, 'youtube');
});

test('clientKind tells the tablet, the resolver and the player apart', () => {
  assert.equal(clientKind('UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)'), 'string');
  assert.equal(clientKind('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'), 'ytdlp');
  assert.equal(clientKind('NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234'), 'avpro');
  assert.equal(clientKind(''), 'avpro');
  assert.equal(clientKind('curl/8.5.0'), 'other');
});

test('Playback: out of credits falls back to YouTube, alerts once, pauses', async () => {
  const alerts = [];
  const tunelio = fakeTunelio({ fail: 402 });
  const p = new Playback({ tunelio, alert: (k) => alerts.push(k) });
  const r = await p.location({ id: 'v2' });
  assert.deepEqual([r.via, r.reason], ['youtube', 'tunelio_failed']);
  assert.equal((await p.location({ id: 'v3' })).reason, 'paused');
  assert.equal(tunelio.calls.length, 1);
  assert.deepEqual(alerts, ['credits_out']);
});

test('Playback: a video Tunelio refuses as age-restricted is remembered: restricted at once, no more /create, no youtube.com (world #305)', async () => {
  let now = 1_000_000;
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); const e = new Error('This video is age-restricted and cannot be downloaded.'); e.status = 404; e.code = 'This video is age-restricted and cannot be downloaded.'; throw e; } };
  const p = new Playback({ tunelio, now: () => now, restrictedHours: 24 });
  const r = await p.location({ id: 'agegate', seconds: 600 });
  assert.deepEqual([r.via, r.reason, r.location], ['restricted', 'restricted', null]);
  assert.deepEqual(p.status({ id: 'agegate' }), { state: 'failed', reason: 'restricted', error: 'restricted' });
  assert.equal((await p.location({ id: 'agegate', seconds: 600 }, { quality: '720p', hls: true })).via, 'restricted');
  assert.equal(p.start({ id: 'agegate' }), null);
  assert.equal(calls.length, 1, 'one /create, then the verdict');
  now += 25 * 3600_000;
  assert.equal(p.restricted('agegate'), false, 'asked again after a day');
  // Any other 404 still falls back to youtube.com.
  const other = new Playback({ tunelio: { enabled: true, async create() { const e = new Error('Video is unavailable'); e.status = 404; throw e; } } });
  assert.equal((await other.location({ id: 'gone' })).via, 'youtube');
});

// Everything-is-OK#783 (review 2026-11-15): every POST /ops/plan calls forceRestricted(id, 0); it must not wipe Tunelio's
// real verdict, or the next play makes another /create that is refused again.
test('Playback: a test plan clears only its own restricted verdict, never the real one from Tunelio (#783)', async () => {
  let now = 1_000_000;
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); const e = new Error('This video is age-restricted and cannot be downloaded.'); e.status = 404; e.code = e.message; throw e; } };
  const p = new Playback({ tunelio, now: () => now, restrictedHours: 24 });
  assert.equal((await p.location({ id: 'agegate', seconds: 600 })).via, 'restricted');
  p.forceRestricted('agegate', 0); // what /ops/plan mode=lower, direct, adaptive, start or clear does
  assert.equal(p.restricted('agegate'), true, 'the real verdict stays');
  now += 60_000; // past the 30 s a failed job is kept
  assert.equal((await p.location({ id: 'agegate', seconds: 600 })).via, 'restricted');
  assert.equal(calls.length, 1, 'no second /create');
  // A plan over the real verdict keeps the later one and gives the real one back when cleared.
  p.forceRestricted('agegate', 5);
  assert.deepEqual(p.forcedRestrictions().map((f) => f.id), ['agegate']);
  p.forceRestricted('agegate', 0);
  assert.equal(p.restricted('agegate'), true, 'cleared: the real verdict is back');
  assert.deepEqual(p.forcedRestrictions(), []);
  // A plan alone is cleared as before.
  p.forceRestricted('plainvideo1', 5);
  assert.equal(p.restricted('plainvideo1'), true);
  p.forceRestricted('plainvideo1', 0);
  assert.equal(p.restricted('plainvideo1'), false);
  now += 25 * 3600_000;
  assert.equal(p.restricted('agegate'), false, 'the real verdict still ends after its day');
});

test('server: an age-restricted video answers restricted to the tablet and fails fast for players (world #305)', async (t) => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 });
  const youtube = { async search() { return { videos: [{ id: 'AAAAAAAAAAA', title: 'a', channel: 'c', length: '1:00', seconds: 60, views: '', age: '', live: false, cc: false }], more: null }; }, thumbnailUrl: (id) => id };
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); const e = new Error('x'); e.status = 404; e.code = 'This video is age-restricted and cannot be downloaded.'; throw e; } };
  const playback = new Playback({ tunelio });
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 1, pool: 50, ticketPlayerHoldMs: 5000 }, store, youtube, playback, tunelio: { enabled: true }, log: () => {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = (p, ua) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: { 'user-agent': ua } });
  const unity = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
  const mf = 'NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234';
  const r = await (await get('/v1/0/s?q=x', unity)).json();
  const ticket = `/v1/0/${r.results[0].t}`;
  const first = await get(ticket, mf);
  assert.equal(first.status, 403, 'the first play learns it and fails fast, no youtube.com redirect');
  assert.equal(first.headers.get('location'), null);
  assert.equal((await first.json()).error, 'restricted');
  for (const ua of [mf, chrome, mf + ' (Android)']) assert.equal((await get(ticket, ua)).status, 403);
  assert.equal((await get(`${ticket}.m3u8`, mf)).status, 403);
  const st = await (await get(ticket, unity)).json();
  assert.deepEqual([st.t, st.state, st.error, st.title], [r.results[0].t, 'failed', 'restricted', 'a']);
  assert.equal(calls.length, 1, 'repeat plays never ask Tunelio again');
});

test('server: /ops/plan mode restricted makes a video answer restricted for a while, with no Tunelio call (#305 test plan)', async (t) => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 });
  const youtube = { async search() { return { videos: [{ id: 'AAAAAAAAAAA', title: 'a', channel: 'c', length: '1:00', seconds: 60, views: '', age: '', live: false, cc: false }], more: null }; }, thumbnailUrl: (id) => id };
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); return { url: `https://cdn.example/${id}.mp4`, quality: '720p', mb: 10 }; } };
  const playback = new Playback({ tunelio });
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 1, pool: 50, statsToken: 'tok' }, store, youtube, playback, tunelio: { enabled: true }, log: () => {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const at = (p) => `http://127.0.0.1:${server.address().port}${p}`;
  const get = (p, ua) => fetch(at(p), { redirect: 'manual', headers: { 'user-agent': ua } });
  const plan = async (qs) => (await fetch(at(`/ops/plan?${qs}`), { method: 'POST', headers: { authorization: 'Bearer tok' } })).json();
  const unity = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
  const mf = 'NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234';
  const set = await plan('id=AAAAAAAAAAA&mode=restricted&minutes=30');
  assert.deepEqual(set.forced.map((x) => [x.id, x.mode]), [['AAAAAAAAAAA', 'restricted']], 'listed with the plans');
  const r = await (await get('/v1/0/s?q=x', unity)).json();
  const ticket = `/v1/0/${r.results[0].t}`;
  const st = await (await get(ticket, unity)).json();
  assert.deepEqual([st.state, st.error], ['failed', 'restricted'], 'the tablet sees it as restricted');
  const play = await get(ticket, mf);
  assert.equal(play.status, 403);
  assert.equal((await play.json()).error, 'restricted');
  assert.equal(calls.length, 0, 'no paid call for a forced verdict');
  assert.deepEqual((await plan('id=AAAAAAAAAAA&mode=clear')).forced, [], 'clear lifts it');
  const after = await get(ticket, mf);
  assert.equal(after.status, 302, 'plays as usual once cleared');
});

test('alerts are throttled per kind', () => {
  let t = 0; const sent = [];
  const alert = makeAlert({ webhook: 'https://example/hook', fetcher: async (u, o) => sent.push(JSON.parse(o.body).content), now: () => t });
  assert.equal(alert('a', 'one'), true);
  assert.equal(alert('a', 'two'), false);
  assert.equal(alert('b', 'three'), true);
  t = 61 * 60_000;
  assert.equal(alert('a', 'four'), true);
  assert.deepEqual(sent, ['one', 'three', 'four']);
});

// Owner, 2026-12-27: "if we can don't unfurl the links". 4 is Discord's SUPPRESS_EMBEDS.
test('alerts: a link in a Discord post never unfolds into a preview', () => {
  const sent = [];
  const alert = makeAlert({ webhook: 'https://example/hook', fetcher: async (u, o) => sent.push(JSON.parse(o.body)) });
  alert('a', 'see https://example.com/x');
  alert.resolve('a', 'ok https://example.com/x');
  assert.deepEqual(sent.map((b) => b.flags), [4, 4]);
});

test('an alert is resolved once, only after it fired; the next failure alerts at once', () => {
  const sent = [];
  const alert = makeAlert({ webhook: 'https://example/hook', fetcher: async (u, o) => sent.push(JSON.parse(o.body).content), now: () => 0 });
  assert.equal(alert.resolve('a', 'a ok'), false); // never fired: nothing to clear
  alert('a', 'a down');
  alert('a', 'a still down');                      // throttled, still open
  assert.equal(alert.resolve('a', 'a ok'), true);
  assert.equal(alert.resolve('a', 'a ok'), false);
  assert.equal(alert('a', 'a down again'), true);  // within the quiet period, but after an all-clear
  assert.deepEqual(sent, ['a down', 'a ok', 'a down again']);
});

const raw = [
  { code: 'en', auto: true }, { code: 'en', auto: false }, { code: 'de-DE', auto: false }, { code: 'ja', auto: false },
  { code: 'ar', auto: false }, { code: 'hi', auto: false }, { code: 'zh-Hant', auto: false }, { code: 'iw', auto: false }, { code: 'ja', auto: false },
];

test('track list: uploader tracks first, unsupported scripts and duplicates dropped', () => {
  assert.deepEqual(orderTracks(raw).map((t) => `${t.code}${t.auto ? '*' : ''}`), ['en', 'de-DE', 'ja', 'zh-Hant', 'iw', 'en*']);
});

test('picking a track for a visitor language', () => {
  const tracks = orderTracks(raw);
  const code = (l) => { const i = pickTrack(tracks, l); return i < 0 ? null : `${tracks[i].code}${tracks[i].auto ? '*' : ''}`; };
  assert.equal(code('ja'), 'ja');
  assert.equal(code('de'), 'de-DE');
  assert.equal(code('he'), 'iw');
  assert.equal(code('zh-HK'), 'zh-Hant');
  assert.equal(code('zh-CN'), null, 'traditional is not offered for simplified');
  assert.equal(code('fr'), null, 'no machine translation');
  assert.equal(code('native'), 'en', 'manual in the spoken language beats auto');
  assert.equal(pickTrack([{ code: 'ko', auto: true }], 'native'), 0);
  assert.equal(pickTrack([{ code: 'en', auto: true }], 'en'), 0);
});

test('display names follow the asking language', () => {
  assert.equal(displayName('ja', 'en'), 'Japanese');
  assert.equal(displayName('ja', 'ja'), '日本語');
  assert.equal(displayName('de-DE', 'tok'), 'German (Germany)');
});

function fakeTranscripts(tracks) {
  const calls = [];
  return { calls, enabled: true, async transcript(id, lang, type) {
    calls.push([lang, type]);
    // Tunelio's behaviour: an unknown language quietly answers with English.
    const hit = tracks.find((t) => t.code === lang && (type === 'any' || (type === 'auto') === t.auto)) ?? tracks.find((t) => t.code === 'en');
    return { language: hit.code, type: hit.auto ? 'auto' : 'manual', tracks, lines: [[0, 1, `${hit.code} line`]] };
  } };
}

test('captions: one call for list + own track, picker by number, cached', async () => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 10, pinHours: 1 });
  const tunelio = fakeTranscripts([{ code: 'en', auto: false }, { code: 'ja', auto: false }, { code: 'en', auto: true }]);
  const c = new TunelioCaptions({ store, tunelio });
  const ja = await c.get('vid', 'ja');
  assert.equal(ja.available, true);
  assert.deepEqual(ja.lines, [[0, 1, 'ja line']]);
  assert.deepEqual(ja.tracks.map((t) => t.name), ['英語', '日本語', '英語']);
  assert.equal(ja.track, 1);
  assert.equal(tunelio.calls.length, 1);
  const auto = await c.track('vid', 2, 'en');
  assert.equal(auto.source, 'auto');
  assert.equal(auto.tracks[2].auto, true);
  assert.equal(tunelio.calls.length, 2);
  await c.get('vid', 'ja'); await c.track('vid', 2);
  assert.equal(tunelio.calls.length, 2, 'cached');
  const fr = await c.get('vid', 'fr');
  assert.deepEqual([fr.available, fr.reason, fr.tracks.length], [false, 'no_track_in_language', 3]);
  assert.equal((await c.track('vid', 9)).available, false);
});

test('captions: a silently substituted track is not shown as the one asked for', async () => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 10, pinHours: 1 });
  const tracks = [{ code: 'en', auto: false }, { code: 'ko', auto: false }];
  const tunelio = { enabled: true, calls: 0, async transcript(id, lang) {
    this.calls++;
    return { language: 'en', type: 'manual', tracks, lines: [[0, 1, 'english']] }; // always English, like a broken track
  } };
  const c = new TunelioCaptions({ store, tunelio });
  const ko = await c.get('v', 'ko');
  assert.deepEqual([ko.available, ko.reason], [false, 'temporarily_unavailable']);
  assert.equal((await c.get('v', 'en')).lines[0][2], 'english');
});

test('server: played ticket redirects through playback; caption track by number', async (t) => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 });
  const youtube = { async search(q) { return { videos: [
    { id: 'AAAAAAAAAAA', title: 'a', channel: '', length: '1:00', seconds: 60, views: '', age: '', live: false, cc: true },
    { id: 'BBBBBBBBBBB', title: 'b', channel: '', length: '', seconds: 0, views: '', age: '', live: true, cc: false }], more: null }; },
    thumbnailUrl: (id) => id };
  const seen = [];
  const playback = { async location(d) { seen.push(d); return { location: d.live ? 'https://www.youtube.com/watch?v=' + d.id : 'https://tunelio.dev/tunnel?id=' + d.id + '&progressive=1', via: 'x' }; } };
  const captions = { async get(id, lang) { return { id, lang, available: true, lines: [], tracks: [{ i: 0 }], track: 0 }; },
    async track(id, i, lang) { return { id, lang, available: true, lines: [[0, 1, `track ${i}`]], track: i }; } };
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 1, pool: 50 }, store, youtube, playback, captions, tunelio: { enabled: true, credits: 7 }, log: () => {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual' });
  const r = await (await get('/v1/0/s?q=x')).json();
  const play = await get(`/v1/0/${r.results[0].t}`);
  assert.equal(play.headers.get('location'), 'https://tunelio.dev/tunnel?id=AAAAAAAAAAA&progressive=1');
  assert.deepEqual(seen[0], { id: 'AAAAAAAAAAA', live: false, seconds: 60, title: 'a', channel: '', desc: '' });
  await get(`/v1/0/${r.results[1].t}`);
  assert.equal(seen[1].live, true);
  const cc = await (await get('/v1/0/cc/12?l=ja')).json();
  assert.deepEqual([cc.track, cc.lang, cc.lines[0][2]], [12, 'ja', 'track 12']);
  const health = await (await get('/healthz')).json();
  assert.deepEqual([health.tunelio, health.credits], [true, 7]);
});

test('server: tickets answer the tablet, the resolver and the player differently while a video builds', async (t) => {
  const store = new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 });
  const youtube = { async search() { return { videos: [{ id: 'AAAAAAAAAAA', title: 'a', channel: '', length: '20:00', seconds: 1200, views: '', age: '', live: false, cc: false }], more: null }; }, thumbnailUrl: (id) => id };
  let release;
  const probe = () => new Promise((r) => { release = () => r({ ok: true, refused: false }); });
  const playback = new Playback({ tunelio: fakeTunelio({ expires: Math.floor(Date.now() / 1000) + 3600 }), probe });
  const counted = [];
  const metrics = { inc: (m, k) => counted.push(k ? `${m}:${k}` : m), gauge() {}, latency(m) { counted.push(m); }, shard() {}, flush() {}, start() { return this; }, close() {} };
  // pcAv1 off: this test isn't about AV1, and with it on the PC codec read fetched the fake tunnel link over the network
  // (a 422 from tunelio.dev, 2026-11-13); a failed read now sends the resolver on (Everything-is-OK#749), so line 399's 302
  // depended on that network answer.
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 1, pool: 50, ticketResolverHoldMs: 50, ticketPlayerHoldMs: 5000, pcAv1: false }, store, youtube, playback, metrics, tunelio: { enabled: true }, log: () => {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = (p, ua) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: { 'user-agent': ua } });
  const unity = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
  const mf = 'NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234';
  const r = await (await get('/v1/0/s?q=x', unity)).json();
  const ticket = `/v1/0/${r.results[0].t}`;
  // The tablet selects the row: a warm answer, the build starts, nothing is "played" yet.
  const w = await (await get(ticket, unity)).json();
  assert.deepEqual([w.state, w.format, typeof w.eta], ['building', 'progressive', 'number']);
  assert.equal(store.lastPlayed(0), null);
  assert.ok(counted.includes('warm'));
  // The resolver gets a plain page quickly instead of waiting 20 s.
  const t0 = Date.now();
  const y = await get(ticket, chrome);
  assert.equal(y.status, 200);
  assert.ok((y.headers.get('content-type') ?? '').startsWith('text/html'));
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(counted.includes('ticket_fastfail'));
  // The player is held until the build is ready, then redirected to the link; the warm counts as played.
  const pending = get(ticket, mf);
  await new Promise((r) => setTimeout(r, 20));
  release();
  const a = await pending;
  assert.equal(a.status, 302);
  assert.equal(a.headers.get('location'), 'https://tunelio.dev/tunnel?id=AAAAAAAAAAA&q=720p&progressive=1'); // the room's quality: 720p by default
  assert.equal(store.lastPlayed(0).videoId, 'AAAAAAAAAAA');
  assert.ok(counted.includes('warm_played'));
  assert.ok(counted.includes('ticket_client:string') && counted.includes('ticket_client:ytdlp') && counted.includes('ticket_client:avpro'));
  // Once ready, the resolver gets the redirect at once and the tablet sees ready.
  assert.equal((await get(ticket, chrome)).status, 302);
  assert.equal((await (await get(ticket, unity)).json()).state, 'ready');
});

test('room quality: 720p by default, a pick per shard, builds kept apart per quality', async (t) => {
  const store = new Store({ path: ':memory:', shards: 2, pool: 100, pinHours: 24 });
  const created = [];
  const tunelio = { enabled: true, credits: 1, async create(id, q) { created.push([id, q]); return { url: `https://tunelio.dev/tunnel?id=${id}&q=${q}`, expires: 9e9, quality: q, fileSize: 1e8 }; } };
  const playback = new Playback({ tunelio, quality: '720p', probe: async () => ({ ok: true }) });
  const youtube = { async search() { return { videos: [{ id: 'AbCdEfGh1jK', title: 't', channel: 'c', length: '20:00', seconds: 1200, views: '', age: '', live: false }], more: null }; }, thumbnailUrl: () => '' };
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 2, pool: 100, tunelioQuality: '720p', tunelioQualities: ['720p', '1080p'], metricsPath: '', tunelioKey: '' },
    store, youtube, tunelio, playback, captions: { async get() { return { available: false }; } }, log: () => {} });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = (p, ua = 'UnityPlayer/2022.3.22f1') => fetch(url + p, { headers: { 'user-agent': ua }, redirect: 'manual' });

  assert.deepEqual(await (await get('/v1/1/q')).json(), { v: 1, shard: 1, quality: '720p', pick: 'auto', default: '720p', options: ['720p', '1080p'] });
  const s = await (await get('/v1/1/s?l=en&q=x')).json();
  const t0 = s.results[0].t;
  assert.equal((await (await get(`/v1/1/${t0}`)).json()).room, '720p');
  const play720 = await get(`/v1/1/${t0}`, 'NSPlayer/12.00');
  assert.match(play720.headers.get('location'), /q=720p&progressive=1$/);

  assert.equal((await (await get('/v1/1/q/1080')).json()).quality, '1080p');
  assert.equal((await (await get('/v1/0/q')).json()).quality, '720p', 'other shards keep the default');
  const st = await (await get(`/v1/1/${t0}`)).json();
  assert.equal(st.room, '1080p');
  const play1080 = await get(`/v1/1/${t0}`, 'NSPlayer/12.00');
  assert.match(play1080.headers.get('location'), /q=1080p&progressive=1$/);
  assert.deepEqual(created, [['AbCdEfGh1jK', '720p'], ['AbCdEfGh1jK', '1080p']], 'one build per quality');

  assert.equal((await get('/v1/1/q/480')).status, 400);
  assert.equal((await (await get('/v1/1/q/480')).json()).error, 'bad_quality');
  assert.equal((await get('/v1/9/q/720')).status, 404);

  // A pick expires (another instance may land on the shard later).
  const old = new Store({ path: ':memory:', shards: 2, pool: 100, pinHours: 24, now: () => 0 });
  old.setQuality(1, '1080p');
  assert.equal(old.quality(1, 3600_000), '1080p');
  old.now = () => 2 * 3600_000;
  assert.equal(old.quality(1, 3600_000), null);
});

test('room quality: q/auto clears the pick', async () => {
  const store = new Store({ path: ':memory:', shards: 2, pool: 10, pinHours: 1 });
  store.setQuality(1, '1080p');
  assert.equal(store.quality(1, 3600_000), '1080p');
  store.setQuality(1, null);
  assert.equal(store.quality(1, 3600_000), null);
});

test('playPlatform: every client and User-Agent seen on prod (2026-11-06), Everything-is-OK#586', () => {
  const RESOLVER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
  const NSPLAYER = 'NSPlayer/12.00.26100.7019 WMFSDK/12.00.26100.7019';
  const QUEST = 'AVProMobileVideo/2026.3.3p1-1937-299983b13b-Release (Linux;Android 14) ExoPlayer';
  const UNITY = 'stagefright/1.2 (Linux;Android 14)';
  const TABLET = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
  for (const [ua, hls, want] of [
    [RESOLVER, false, 'pc'], [NSPLAYER, false, 'pc'], ['', false, 'pc'],
    [QUEST, false, 'android'], [QUEST, true, 'android'], [UNITY, false, 'android'], [UNITY, true, 'android'],
    [RESOLVER, true, 'android'], // only the world's Android build bakes .m3u8 tickets
    ['Mozilla/5.0 (Linux; Android 14; Quest 3) Chrome/149.0 Mobile Safari/537.36', false, 'android'],
    ['Mozilla/5.0 (X11; Linux x86_64) Chrome/149.0 Safari/537.36', false, null],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1.15', false, null],
    ['curl/8.5.0', false, null], [TABLET, false, null],
  ]) assert.equal(playPlatform(ua, hls), want, `${ua} hls=${hls}`);
});

test('isAndroidPlayer: the Quest players (seen 2026-10-22), not the PC player, the resolver or the tablet', () => {
  assert.equal(isAndroidPlayer('AVProMobileVideo/2026.3.3p2-1921-15c4a824b2-Release (Linux;Android 14) ExoPlayer'), true);
  assert.equal(isAndroidPlayer('stagefright/1.2 (Linux;Android 14)'), true);
  assert.equal(isAndroidPlayer('NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234'), false);
  assert.equal(isAndroidPlayer('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'), false);
  assert.equal(isAndroidPlayer('UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV) Android'), false);
  assert.equal(isAndroidPlayer(''), false);
  assert.equal(isAndroidPlayer(undefined), false);
});

test('Tunelio /create gives up after createTimeoutMs and remembers when', async () => {
  const hang = (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))));
  const t = new Tunelio({ key: 'k', fetcher: hang, timeoutMs: 5000, createTimeoutMs: 50, now: () => 1234 });
  const t0 = Date.now();
  await assert.rejects(t.create('dQw4w9WgXcQ', '720p'), (e) => e.code === 'timeout');
  assert.ok(Date.now() - t0 < 1000, 'the short /create timeout');
  assert.equal(t.timedOutAt, 1234);
});

// World #420: Tunelio refuses a video as too long and home takes no build.
async function tooLongApp(t, { home = undefined, config = {}, video = {}, playback: given = null } = {}) {
  const store = new Store({ path: ':memory:', shards: 1, pool: 50, pinHours: 24 });
  const youtube = { async search() { return { videos: [{ id: 'AAAAAAAAAAA', title: 'a', channel: 'c', length: '24:00:00', seconds: 86400, views: '', age: '', live: false, cc: false, ...video }], more: null }; }, thumbnailUrl: (id) => id };
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); const e = new Error('Video is too long.'); e.status = 413; e.code = 'Video is too long.'; throw e; } };
  const playback = given ?? new Playback({ tunelio });
  const counts = {};
  const metrics = new Proxy({ counts, inc(m, k = '') { counts[m + ':' + k] = (counts[m + ':' + k] ?? 0) + 1; } }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  // questMp4 off: these are the #420 rules for every player of a .m3u8 ticket; with it on (#584) AVPro's first load of a
  // long video is "not a video" while the mp4's /create runs (tested in test/adaptive.test.js).
  const app = createApp({ adaptiveFetch: codecFetch(), config: { ...base, shards: 1, pool: 50, ticketPlayerHoldMs: 5000, homeAndroid: true, videoMaxSeconds: 0, questMp4: false, ...config }, store, youtube, playback, tunelio: { enabled: true }, metrics, log: () => {}, ...(home ? { home } : {}) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = (p, ua) => fetch('http://127.0.0.1:' + server.address().port + p, { redirect: 'manual', headers: { 'user-agent': ua } });
  const r = await (await get('/v1/0/s?q=x', UNITY)).json();
  // Over the cap the search lists nothing (world #455), so results[0] is absent there.
  return { get, calls, metrics, store, ticket: '/v1/0/' + r.results[0]?.t, t: r.results[0]?.t };
}
const UNITY = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const WMF = 'NSPlayer/12.00.26100.1234 WMFSDK/12.00.26100.1234';
const AVPRO_QUEST = 'AVProMobileVideo/2026.3.3p2 (Linux;Android 14) ExoPlayer';
// A home that always refuses for room while a worker is free; counts its checks like home_no_room's log lines.
const refusingHome = () => ({ enabled: true, starts: 0, worker: () => ({ id: 'w' }), peek: () => null, start() { this.starts++; return null; }, other: () => null, isUneven: () => false, state: () => ({}), sweep() {} });

test('too long: a Quest gets state failed, reason and error too_long, and a fast 403; one /create (world #420)', async (t) => {
  const a = await tooLongApp(t);
  const first = await a.get(a.ticket + '.m3u8', AVPRO_QUEST);
  assert.equal(first.status, 403, 'not a youtube.com link it would retry');
  assert.equal(first.headers.get('location'), null);
  assert.deepEqual(await first.json().then((b) => b.error), 'too_long');
  for (let i = 0; i < 3; i++) assert.equal((await a.get(a.ticket + '.m3u8', AVPRO_QUEST)).status, 403);
  assert.equal((await a.get(a.ticket, AVPRO_QUEST)).status, 403, 'an Android player on a plain ticket too');
  const st = await (await a.get(a.ticket + '.m3u8', UNITY)).json();
  assert.deepEqual([st.t, st.state, st.reason, st.error, st.title], [a.t, 'failed', 'too_long', 'too_long', 'a']);
  assert.equal(a.calls.length, 1, 'never asks Tunelio again');
  assert.equal(a.metrics.counts['ticket_too_long:'], 6);
});

test('too long, under the cap: a PC keeps the youtube.com link and its tablet says so, not failed (world #420)', async (t) => {
  const a = await tooLongApp(t);
  for (let i = 0; i < 2; i++) {
    const play = await a.get(a.ticket, WMF);
    assert.equal(play.status, 302);
    assert.equal(play.headers.get('location'), 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  }
  const st = await (await a.get(a.ticket, UNITY)).json();
  assert.deepEqual([st.state, st.reason, st.error], ['youtube', 'too_long', undefined]);
  assert.equal(a.calls.length, 1);
  assert.equal(a.metrics.counts['ticket_too_long:'], undefined);
  assert.equal(a.metrics.counts['play_fallback:too_long'], 1);
});

test('a 720p file Tunelio refuses for size, under the cap: too_long on a Quest, the link on a PC (world #420)', async (t) => {
  const creates = [];
  const tunelio = { enabled: true, async create(id, quality) { creates.push(quality); return { url: 'https://t/x?a=1', quality, fileSize: 6e9, expires: 0 }; } };
  const playback = new Playback({ tunelio, quality: '720p', lowerQuality: '720p', probe: async () => ({ ok: false, refused: true, status: 413 }) });
  const a = await tooLongApp(t, { playback, config: { videoMaxSeconds: 43200, tunelioQuality: '720p' }, video: { seconds: 31000 } });
  const quest = await a.get(a.ticket + '.m3u8', AVPRO_QUEST);
  assert.equal(quest.status, 403);
  assert.equal((await quest.json()).error, 'too_long');
  const questTablet = await (await a.get(a.ticket + '.m3u8', UNITY)).json();
  assert.deepEqual([questTablet.state, questTablet.reason, questTablet.error], ['failed', 'too_long', 'too_long']);
  assert.equal(a.metrics.counts['ticket_too_long:'], 2, 'the tablet counts too');
  const pc = await a.get(a.ticket, WMF);
  assert.equal(pc.status, 302);
  assert.equal(pc.headers.get('location'), 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  const pcTablet = await (await a.get(a.ticket, UNITY)).json();
  assert.deepEqual([pcTablet.state, pcTablet.reason, pcTablet.error], ['youtube', 'too_long', undefined]);
  assert.equal(a.metrics.counts['ticket_too_long:'], 2);
  assert.ok(creates.length <= 2, 'one per job, shared or not: ' + creates.length);
});

test('Playback: a stray first-byte 413 on a small file is a failed build, retried in 30 s (world #420)', async () => {
  let now = 1000;
  const creates = [];
  const tunelio = { enabled: true, async create(id, quality) { creates.push(quality); return { url: 'https://t/x?a=1', quality, fileSize: 800e6, expires: 0 }; } };
  const p = new Playback({ tunelio, now: () => now, lowerQuality: '720p', probe: async () => ({ ok: false, refused: true, status: 413 }) });
  const data = { id: 'small', seconds: 600 };
  assert.equal((await p.location(data, { quality: '720p', hls: true })).reason, 'build_failed');
  assert.equal(p.status(data, { quality: '720p', hls: true }).state, 'failed');
  now += 31_000;
  assert.equal(p.start(data, '720p', { hls: true }).state, 'building', 'asked again');
});

test('Playback: a 4389 MB 720p HLS refused for size is remembered as too_long, not retried; 3.9 GB is a failed build (Everything-is-OK#577)', async () => {
  let now = 1000;
  for (const [mb, reason] of [[4389, 'too_long'], [3900, 'build_failed']]) {
    const tunelio = { enabled: true, async create(id, quality) { return { url: 'https://t/x?a=1', quality, fileSize: mb * 1e6, expires: 0 }; } };
    const p = new Playback({ tunelio, now: () => now, lowerQuality: '720p', probe: async () => ({ ok: false, refused: true, status: 413 }) });
    const data = { id: 'sF80I-TQiW0', seconds: 42825 };
    assert.equal((await p.location(data, { quality: '720p', hls: true })).reason, reason, `${mb} MB`);
    now += 31_000;
    assert.equal(p.start(data, '720p', { hls: true })?.state === 'building', reason === 'build_failed', `${mb} MB: asked again only when not remembered`);
  }
});

test('VIDEO_MAX_HOURS: the default is 12 h; only an explicit 0 is off; empty or garbage keeps the default (world #420)', () => {
  for (const raw of [undefined, '', ' ', 'abc', '12h', '-5', '0x10', 'NaN', '1e3']) assert.equal(videoMaxSeconds(raw), 43200, String(raw));
  assert.equal(videoMaxSeconds('0'), 0);
  assert.equal(videoMaxSeconds('14'), 50400);
  assert.equal(videoMaxSeconds('1.5'), 5400);
  assert.equal(videoMaxSeconds(' 14 '), 50400);
});

test('over the cap, a pasted link: too_long on PC and Quest, no /create, no home build (world #420)', async (t) => {
  const home = refusingHome();
  const a = await tooLongApp(t, { home, config: { videoMaxSeconds: 43200 }, video: { seconds: 172800 } });
  const q = encodeURIComponent('https://www.youtube.com/watch?v=AAAAAAAAAAA');
  for (const [path, ua] of [['/v1/0/s?q=' + q, WMF], ['/v1/0/s.m3u8?q=' + q, AVPRO_QUEST]]) {
    const play = await a.get(path, ua);
    assert.equal(play.status, 403, path);
    assert.equal((await play.json()).error, 'too_long');
  }
  assert.equal(a.calls.length, 0);
  assert.equal(home.starts, 0);
});

test('over the cap: too_long for every client, no /create and no home build (world #420)', async (t) => {
  const home = refusingHome();
  const a = await tooLongApp(t, { home, config: { videoMaxSeconds: 43200 }, video: { seconds: 43201 } });
  // Search no longer lists one (world #455); a ticket bound before that, or by a pasted link, still gets here.
  const ticket = '/v1/0/' + a.store.allocate(0, [{ kind: 'video', data: { id: 'AAAAAAAAAAA', live: false, seconds: 43201 } }])[0];
  for (const [path, ua] of [[ticket, WMF], [ticket, CHROME], [ticket + '.m3u8', AVPRO_QUEST], [ticket + '.m3u8', CHROME]]) {
    const play = await a.get(path, ua);
    assert.equal(play.status, 403, path + ' ' + ua);
    assert.equal((await play.json()).error, 'too_long');
  }
  for (const path of [ticket, ticket + '.m3u8']) {
    const st = await (await a.get(path, UNITY)).json();
    assert.deepEqual([st.state, st.reason, st.error], ['failed', 'too_long', 'too_long']);
  }
  assert.equal(a.calls.length, 0);
  assert.equal(home.starts, 0);
  assert.equal(a.metrics.counts['ticket_too_long:'], 6);
});

test('the cap: exactly at it, a live stream and an unknown length all go on as usual (world #420)', async (t) => {
  const config = { videoMaxSeconds: 43200 };
  for (const video of [{ seconds: 43200 }, { seconds: 0 }]) {
    const a = await tooLongApp(t, { config, video });
    assert.equal((await a.get(a.ticket, WMF)).status, 302, 'Tunelio is asked, refuses here, and the PC keeps the link');
    assert.equal(a.calls.length, 1);
  }
  const live = await tooLongApp(t, { config, video: { seconds: 90000, live: true } });
  const play = await live.get(live.ticket, WMF);
  assert.equal(play.status, 302);
  assert.equal(play.headers.get('location'), 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  assert.equal(live.calls.length, 0);
  assert.equal(live.metrics.counts['ticket_too_long:'], undefined);
});

test('home refused for room: one check per video in 5 min, however many retries and polls (world #420)', async (t) => {
  const home = refusingHome();
  const a = await tooLongApp(t, { home });
  for (let i = 0; i < 5; i++) {
    assert.equal((await a.get(a.ticket + '.m3u8', AVPRO_QUEST)).status, 403);
    assert.equal((await (await a.get(a.ticket + '.m3u8', UNITY)).json()).error, 'too_long');
  }
  assert.equal((await a.get(a.ticket, WMF)).status, 302, 'the PC is answered too');
  assert.equal(home.starts, 1);
  assert.equal(a.calls.length, 1);
});

test('too long, home takes it: the Quest plays home, no too_long (world #420)', async (t) => {
  const s = { id: 'AAAAAAAAAAA', quality: '720p', state: 'ready', why: null, ended: true, endlist: true };
  const home = { ...refusingHome(), start() { this.starts++; return s; }, wait: async () => s, settle: async () => {}, url: () => 'http://h/home/x/index.m3u8', peek: () => null, save() {}, eta: () => 0 };
  const a = await tooLongApp(t, { home });
  const play = await a.get(a.ticket + '.m3u8', AVPRO_QUEST);
  assert.equal(play.status, 302);
  assert.equal(play.headers.get('location'), 'http://h/home/x/index.m3u8');
  assert.equal(a.metrics.counts['ticket_too_long:'], undefined);
});

test('Playback: a first-byte 413 at the lowest quality is too_long for a day on that job; at a higher one, or on HLS with a progressive file, it is not (world #420)', async () => {
  let now = 1000;
  const creates = [];
  const tunelio = { enabled: true, async create(id, quality) { creates.push(quality); return { url: 'https://t/x?a=1', quality, fileSize: 6e9, expires: 0 }; } };
  const p = new Playback({ tunelio, now: () => now, restrictedHours: 24, lowerQuality: '720p', progressiveMaxMb: 99999, maxMbForQuality: 99999, probe: async (u) => (/hls=1/.test(u) ? { ok: false, refused: true, status: 413 } : { ok: true, status: 206 }) });
  const data = { id: 'big', seconds: 30000 };
  const hls = await p.location(data, { quality: '720p', hls: true });
  assert.deepEqual([hls.via, hls.reason], ['youtube', 'too_long']);
  assert.deepEqual(p.status(data, { quality: '720p', hls: true }), { state: 'youtube', reason: 'too_long' });
  now += 3600_000;
  await p.location(data, { quality: '720p', hls: true });
  assert.equal(creates.length, 1, 'no second /create within the day');
  assert.equal(p.tooLong('big'), false, 'the video itself is not marked');
  assert.equal((await p.location(data, { quality: '720p' })).via, 'tunelio', 'its progressive file still plays');
  assert.equal((await p.location(data, { quality: '1080p', hls: true })).reason, 'build_failed');
});

test('Playback: a refused too-long video is remembered for a day, another failure is not', async () => {
  let now = 1000;
  const calls = [];
  const tunelio = { enabled: true, async create(id) { calls.push(id); const e = new Error(id === 'long' ? 'Video is too long.' : 'boom'); e.status = id === 'long' ? 413 : 500; throw e; } };
  const p = new Playback({ tunelio, now: () => now, restrictedHours: 24 });
  const r = await p.location({ id: 'long', seconds: 90000 });
  assert.deepEqual([r.via, r.reason], ['youtube', 'too_long']);
  assert.deepEqual(p.status({ id: 'long' }), { state: 'youtube', reason: 'too_long' });
  assert.equal(p.start({ id: 'long' }), null);
  await assert.rejects(p.size({ id: 'long' }, '1080p'), /too long/);
  assert.equal(calls.length, 1);
  now += 24 * 3600_000;
  assert.equal(p.tooLong('long'), false, 'asked again after a day');
  const other = await p.location({ id: 'other', seconds: 60 });
  assert.equal(other.reason, 'tunelio_failed');
  assert.equal(p.tooLong('other'), false);
});

test('too long with playback plans on: planning stops asking Tunelio once it has refused (world #420)', async (t) => {
  const a = await tooLongApp(t, { config: { adaptiveHls: true } });
  assert.equal((await a.get(a.ticket, WMF)).status, 302);
  const after = a.calls.length;
  for (let i = 0; i < 3; i++) await a.get(a.ticket, WMF);
  for (let i = 0; i < 3; i++) await a.get(a.ticket + '.m3u8', AVPRO_QUEST);
  await a.get(a.ticket, UNITY);
  assert.equal(a.calls.length, after);
});

test('too long, a video home would not take at first: home is still tried before the answer (world #420)', async (t) => {
  const s = { id: 'AAAAAAAAAAA', quality: '720p', state: 'ready', why: null, ended: true, endlist: true };
  const home = { ...refusingHome(), isUneven: () => true, start() { this.starts++; return s; }, wait: async () => s, settle: async () => {}, url: () => 'http://h/home/x/index.m3u8', save() {}, eta: () => 0 };
  const a = await tooLongApp(t, { home });
  const play = await a.get(a.ticket + '.m3u8', AVPRO_QUEST);
  assert.equal(play.status, 302);
  assert.equal(play.headers.get('location'), 'http://h/home/x/index.m3u8');
  assert.equal(home.starts, 1);
});

test('Playback: only a 413 is remembered as too long, not a 504 that says "too long"', async () => {
  const tunelio = { enabled: true, async create() { const e = new Error('Upstream took too long to respond.'); e.status = 504; throw e; } };
  const p = new Playback({ tunelio });
  const r = await p.location({ id: 'slow', seconds: 600 });
  assert.equal(r.reason, 'tunelio_failed');
  assert.equal(p.tooLong('slow'), false);
});
