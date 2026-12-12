// Everything-is-OK#1153: the Unity editor's play-mode loads (an agent's test run) are not visitors' joins.
// Through the real request path; the counts are read back from the metrics database, as /stats and the exporter read them.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Metrics, openMetricsDb, checkedKey } from '../src/metrics.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { config as base } from '../src/config.js';

// The strings: the editor's, read from a UnityWebRequest at 127.0.0.1 on 2026-12-12 21:06:31Z (X-Unity-Version 2022.3.22f1);
// the PC client's, recorded in src/server.js on 2026-10-30; the Quest's, a fixture (not observed).
const EDITOR = 'UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';
const PC = 'UnityPlayer/6000.0.67f1-DWR (UnityWebRequest/1.0, libcurl/8.10.1-DEV)';
const QUEST = 'UnityPlayer/6000.0.67f1-DWR (UnityWebRequest/1.0, libcurl/8.10.1-DEV) Android';

async function start(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'jyt-editor-'));
  const path = join(dir, 'metrics.db');
  const config = { ...base, shards: 4, pool: 200, resultsPerPage: 4, searchesPerMinutePerIp: 1000, metricsPath: path, statsToken: 'tok', monitorDb: '' };
  const store = new Store({ path: ':memory:', shards: 4, pool: 200, pinHours: 24 });
  const youtube = {
    async search() { return { videos: [{ id: 'aaaaaaaaaaa', title: 't', channel: 'c', length: '', seconds: 120, views: '', age: '', live: false, cc: true }], more: async () => ({ videos: [], more: null }) }; },
    thumbnailUrl: (id) => id,
  };
  const metrics = new Metrics({ path, tz: config.metricsTz });
  const app = createApp({ config, store, youtube, playback: { async location() { return { location: 'https://x', via: 'youtube' }; } }, captions: {}, metrics, tunelio: { enabled: true, credits: 1 }, log: (l) => lines.push(l) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let ip = 0;
  // One IP per call, so the per-IP limits never decide a count. `headers: null` sends no User-Agent of its own (undici adds "node").
  const get = (p, headers) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual', headers: { 'x-forwarded-for': `198.51.100.${++ip}`, ...headers } });
  const counts = () => {
    metrics.flush();
    const db = openMetricsDb(path);
    try {
      const by = {};
      for (const r of db.prepare('SELECT metric, key, value FROM daily').all()) (by[r.metric] ??= {})[r.key] = r.value;
      return by;
    } finally { db.close(); }
  };
  const done = () => { server.close(); metrics.close(); rmSync(dir, { recursive: true, force: true }); };
  return { get, counts, done };
}

// One client's three loads: the bare search address (a join), a search with a query, the caption list.
async function visit(s, headers) {
  assert.equal((await s.get('/v1/1/s?l=th&q=', headers)).status, 400);
  assert.equal((await s.get('/v1/1/s?l=th&q=' + encodeURIComponent('→ rain'), headers)).status, 200);
  await s.get('/v1/1/cc/th', headers);
}

test('the editor key takes only the three loads, and no language', () => {
  for (const k of ['join', 'search', 'cc_list']) assert.equal(checkedKey('editor', k), k);
  for (const k of ['th', 'rain sounds', '203.0.113.7', '']) assert.equal(checkedKey('editor', k), 'other', k);
});

test('an editor load is counted under editor and not as a visitor: join, join_lang, search_lang, cc_list_lang', async (t) => {
  const lines = [];
  const s = await start(lines);
  t.after(s.done);
  await visit(s, { 'user-agent': EDITOR, 'x-unity-version': '2022.3.22f1' });
  const c = s.counts();
  assert.deepEqual(c.editor, { join: 1, search: 1, cc_list: 1 });
  assert.equal(c.join, undefined, 'no visitor join');
  assert.equal(c.join_lang, undefined);
  assert.equal(c.search_lang, undefined);
  assert.equal(c.cc_list_lang, undefined);
  // The load is still a search and a list load (the failure rate's denominator, the cost side).
  assert.deepEqual(c.search, { '': 1 });
  assert.deepEqual(c.cc_list, { '': 1 });
  const shapes = lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'search_shape');
  assert.deepEqual(shapes.map((l) => l.device), ['editor', 'editor']);
  assert.ok(!lines.some((l) => l.includes('UnityPlayer')), 'the User-Agent itself is not logged');
});

test('a PC client, a Quest, an empty, an unknown and a browser User-Agent count as visitors, where they counted before', async (t) => {
  const lines = [];
  const s = await start(lines);
  t.after(s.done);
  const clients = [['pc', { 'user-agent': PC }], ['quest', { 'user-agent': QUEST }], ['empty', { 'user-agent': '' }], ['unknown', { 'user-agent': 'Foo/1.0' }],
    ['node', {}]]; // no header of ours: undici sends its own "node"
  let n = 0;
  for (const [name, headers] of clients) {
    n++;
    await visit(s, headers);
    const c = s.counts();
    assert.equal(c.editor, undefined, `${name}: not editor`);
    assert.deepEqual(c.join, { '': n }, `${name}: a join`);
    assert.deepEqual(c.join_lang, { th: n }, `${name}: a join in its language`);
    assert.deepEqual(c.search_lang, { th: n }, `${name}: a search in its language`);
    assert.deepEqual(c.cc_list_lang, { th: n }, `${name}: a caption list in its language`);
  }
  const devices = lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'search_shape').map((l) => l.device);
  assert.deepEqual(devices, ['unity', 'unity', 'android', 'android', 'none', 'none', 'other', 'other', 'other', 'other'], 'two shape lines per client');
});

test('editor and visitors side by side: each lands in its own count', async (t) => {
  const s = await start([]);
  t.after(s.done);
  await visit(s, { 'user-agent': EDITOR });
  await visit(s, { 'user-agent': PC });
  await visit(s, { 'user-agent': EDITOR });
  await visit(s, { 'user-agent': QUEST });
  const c = s.counts();
  assert.deepEqual(c.editor, { join: 2, search: 2, cc_list: 2 });
  assert.deepEqual(c.join, { '': 2 });
  assert.deepEqual(c.join_lang, { th: 2 });
  assert.deepEqual(c.search, { '': 4 });
  assert.deepEqual(c.search_lang, { th: 2 });
  assert.deepEqual(c.cc_list_lang, { th: 2 });
});

test('a stock UnityPlayer string is the editor only without -DWR in the User-Agent and in X-Unity-Version', async (t) => {
  const s = await start([]);
  t.after(s.done);
  await visit(s, { 'user-agent': EDITOR });                                              // editor
  await visit(s, { 'user-agent': EDITOR, 'x-unity-version': '6000.0.67f1-DWR' });        // the header says a VRChat build: a visitor
  await visit(s, { 'user-agent': 'UnityPlayer/2022.3.22f1-DWR (UnityWebRequest/1.0)' }); // -DWR in the User-Agent: a visitor
  const c = s.counts();
  assert.deepEqual(c.editor, { join: 1, search: 1, cc_list: 1 });
  assert.deepEqual(c.join, { '': 2 });
});

test('the video report and the tablet keep their behaviour for an editor User-Agent: device editor, still a string load', async (t) => {
  const lines = [];
  const s = await start(lines);
  t.after(s.done);
  const r = await s.get('/v1/0/r/tester/frozen', { 'user-agent': EDITOR });
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(lines.map((l) => JSON.parse(l)).findLast((l) => l.event === 'video_report').device, 'editor');
});
