import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HTTP_ROUTES, openMetricsDb, recordPoll } from '../src/metrics.js';
import { render } from '../metrics/exporter.js';

const NOW = Date.parse('2026-10-20T15:00:00Z');

function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), 'exporter-'));
  const metricsDb = join(dir, 'metrics.db');
  const db = openMetricsDb(metricsDb);
  const put = db.prepare('INSERT INTO daily (day, metric, key, value) VALUES (?, ?, ?, ?)');
  for (const [d, m, k, v] of [
    ['2026-10-19', 'play_outcome', 'visitor:android:home:f20', 2], ['2026-10-20', 'play_outcome', 'visitor:android:home:f20', 1], ['2026-10-20', 'play_outcome', 'visitor:android:adaptive:f5', 4],
    ['2026-10-20', 'play_outcome', 'visitor:android:adaptive:fmax', 1], ['2026-10-20', 'play_outcome', 'visitor:android:home:eplayer', 5], ['2026-10-20', 'play_outcome', 'other', 9],
    ['2026-10-18', 'search', '', 40], ['2026-10-19', 'search', '', 10], ['2026-10-19', 'play_route', 'tunelio-hls', 3],
    ['2026-10-19', 'search_ms', '1000', 4], ['2026-10-19', 'search_ms', '3000', 1], ['2026-10-19', 'search_ms', 'inf', 1],
    ['2026-10-19', 'video_report', 'tester:frozen', 2], ['2026-10-20', 'video_report', 'tester:frozen', 1], ['2026-10-20', 'video_report', 'visitor:resync', 4],
  ]) put.run(d, m, k, v);
  db.prepare('INSERT INTO gauges (day, metric, key, value, at) VALUES (?, ?, ?, ?, ?)').run('2026-10-19', 'credits_remaining', '', 4000, NOW);
  for (const [d, k, v] of [['2026-10-19', 'mb', 9000], ['2026-10-20', 'mb', 2500], ['2026-10-20', 'workers', 1]]) {
    db.prepare('INSERT INTO gauges (day, metric, key, value, at) VALUES (?, ?, ?, ?, ?)').run(d, 'home_today', k, v, NOW);
  }
  for (const [h, k] of [['2026-10-20T09', '3'], ['2026-10-20T10', '3'], ['2026-10-20T10', '0']]) {
    db.prepare('INSERT INTO hourly (hour, metric, key, value) VALUES (?, ?, ?, 1)').run(h, 'shard', k);
  }
  put.run('2026-10-19', 'home_start_s', '5', 2);
  for (const [d, k, v] of [['2026-10-20', 'linode', 1500], ['2026-10-19', 'linode', 500], ['2026-09-30', 'linode', 9999], ['2026-10-20', 'home', 40]]) put.run(d, 'transfer', k, v);
  recordPoll(db, { ts: NOW - 60_000, source: 'world:prod', values: { visits: 1040, occupants: 2 } });
  recordPoll(db, { ts: NOW - 3600_000, source: 'world:prod', values: { visits: 1000 } });
  db.prepare('INSERT INTO releases (source, version, at, detected) VALUES (?, ?, ?, ?)').run('world:prod', '104', NOW - 86400_000, NOW);
  db.close();

  const monitorDb = join(dir, 'monitor.db');
  const m = new DatabaseSync(monitorDb);
  m.exec(`CREATE TABLE slots (key TEXT PRIMARY KEY, idx INTEGER, playlist TEXT, baked_video TEXT, current_video TEXT, kind TEXT,
      category TEXT, title TEXT, channel TEXT, channel_id TEXT, baked_hidden INTEGER, auto_hidden INTEGER DEFAULT 0, auto_reason TEXT);
    CREATE TABLE streams (video_id TEXT PRIMARY KEY, height INTEGER, flash_verdict TEXT, flash_max INTEGER, flash_at REAL, last_status TEXT, last_seen REAL);
    CREATE TABLE checks (id INTEGER PRIMARY KEY, ts REAL, slot_key TEXT, status TEXT, source TEXT);
    CREATE TABLE flash (id INTEGER PRIMARY KEY, ts REAL, verdict TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, created REAL, video_id TEXT, claimed REAL, runner TEXT, done REAL, reason TEXT);
    CREATE TABLE quota (day TEXT, ts REAL, units INTEGER, what TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY, ts REAL, slot_key TEXT, kind TEXT, video_id TEXT, detail TEXT);
    INSERT INTO events (ts, slot_key, kind, video_id, detail) VALUES (1, 'lofi-study', 'yt_refusal', 'vidB', 'bot'),
      (2, 'lofi-study', 'yt_refusal', 'vidB', 'bot'), (3, 'jack-retro', 'yt_refusal', 'vidC', 'Sign in vidD'), (4, 'lofi-study', 'down', 'vidB', 'x');
    INSERT INTO slots VALUES ('lofi-study', 0, 'PL1', 'vidA', 'vidB', 'live', 'music', 't', 'c', 'UC', 0, 0, NULL);
    INSERT INTO slots VALUES ('jack-retro', 1, NULL, 'vidC', NULL, 'live', 'games', 't', 'c', 'UC', 0, 1, 'flash: 9/s');
    INSERT INTO streams VALUES ('vidB', 1080, 'pass', 1, 1760970000, 'live', 1760970000);
    INSERT INTO streams VALUES ('vidC', 720, 'fail', 9, 1760960000, 'live', 1760960000);
    INSERT INTO checks (ts, slot_key, status, source) VALUES (1760970500, 'lofi-study', 'live', 'api');
    INSERT INTO flash (ts, verdict) VALUES (1, 'pass'), (2, 'pass'), (3, 'fail');
    INSERT INTO jobs (created, video_id, claimed, runner, done) VALUES (1760970000, 'vidB', 1760970100, 'optiplex', 1760970200);
    INSERT INTO jobs (created, video_id, reason) VALUES (${NOW / 1000 - 600}, 'vidD', 'new');
    INSERT INTO quota VALUES ('2026-10-20', 1, 66, 'daily');`);
  m.close();
  return { dir, metricsDb, monitorDb };
}

test('exporter: usage counters, histograms, polls, slots, flash checks, jobs, health', async () => {
  const f = fixtures();
  try {
    const health = { ok: true, workers: 1, tunelio: true, apiUnitsToday: 12 };
    const text = await render({ metricsDb: f.metricsDb, monitorDb: f.monitorDb, healthUrl: 'http://x/healthz', now: NOW,
      fetchImpl: async () => ({ ok: true, json: async () => health }) });
    const has = (line) => assert.ok(text.split('\n').includes(line), `missing: ${line}\n${text}`);
    has('# TYPE eiok_events_total counter');
    has('eiok_events_total{metric="search",key=""} 50');
    has('eiok_events_total{metric="play_route",key="tunelio-hls"} 3');
    has('# TYPE eiok_search_seconds histogram');
    has('eiok_search_seconds_bucket{le="1"} 4');
    has('eiok_search_seconds_bucket{le="3"} 5');
    has('eiok_search_seconds_bucket{le="+Inf"} 6');
    has('eiok_transfer_bytes{host="linode",period="today"} 1500000000');
    has('eiok_transfer_bytes{host="linode",period="month"} 2000000000'); // September's row is not this month
    has('eiok_transfer_bytes{host="home",period="today"} 40000000');
    has('eiok_transfer_bytes{host="home",period="month"} 40000000');
    has('eiok_search_seconds_count 6');
    // Play outcomes (world #274): seen sets only; the histogram from 0; not also in eiok_events_total.
    has('eiok_play_outcome_total{who="visitor",platform="android",plan="home",outcome="f20"} 3');
    has('eiok_play_outcome_total{who="visitor",platform="android",plan="home",outcome="eplayer"} 5');
    assert.ok(!text.includes('outcome="f90"') && !text.includes('metric="play_outcome"') && !text.includes('outcome="other"'));
    has('eiok_play_first_frame_seconds_bucket{who="visitor",platform="android",le="5"} 4');
    has('eiok_play_first_frame_seconds_bucket{who="visitor",platform="android",le="20"} 7');
    has('eiok_play_first_frame_seconds_bucket{who="visitor",platform="android",le="+Inf"} 8');
    has('eiok_play_first_frame_seconds_count{who="visitor",platform="android"} 8');
    has('eiok_play_first_frame_seconds_bucket{who="tester",platform="pc",le="+Inf"} 0');
    has('eiok_credits_remaining 4000');
    has('eiok_home_today{key="mb"} 2500');
    has('eiok_home_today{key="workers"} 1');
    assert.ok(!text.includes('eiok_home_today{key="mb"} 9000'), 'only today\'s rows');
    has('eiok_shard_active_hours_total{shard="3"} 2');
    has('eiok_shard_active_hours_total{shard="0"} 1');
    has('eiok_home_start_seconds_bucket{le="5"} 2');
    has('eiok_poll{source="world:prod",metric="visits"} 1040');
    has('eiok_release_timestamp_seconds{source="world:prod",version="104"} ' + (NOW - 86400_000) / 1000);
    has('eiok_slot_hidden{slot="jack-retro",kind="live",category="games",reason="flash"} 1');
    has('eiok_slot_flash_max{slot="lofi-study",kind="live",category="music"} 1');
    has('eiok_slot_flash_pass{slot="jack-retro",kind="live",category="games"} 0');
    has('eiok_slot_height{slot="lofi-study",kind="live",category="music"} 1080');
    has('eiok_flash_checks_total{verdict="fail"} 1');
    // Video reports (world #353): every who and kind from 0, so increase() sees the first report.
    has('eiok_video_report_total{who="tester",kind="frozen"} 3');
    has('eiok_video_report_total{who="visitor",kind="resync"} 4');
    has('eiok_video_report_total{who="tester",kind="autoresync"} 0');
    has('eiok_tunelio_probe_read_minutes_total 0'); // from 0 so increase() sees the first (#361)
    has('eiok_tunelio_probe_cuts_total 0');
    has('eiok_tunelio_probe_reopen_fail_total 0');
    has('eiok_tunelio_probe_open_fail_total 0');
    // The flash worker's YouTube refusals, by class only (a detail that isn't a class is dropped).
    has('eiok_events_total{metric="yt_refusal",key="flash:bot"} 2');
    has('eiok_events_total{metric="yt_refusal",key="flash:rate"} 0');
    assert.doesNotMatch(text, /flash:Sign/);
    // eiok-captions-empty: both counts from 0, so increase() sees the first.
    has('eiok_events_total{metric="cc_outcome",key="none"} 0');
    has('eiok_events_total{metric="cc_outcome",key="tracks"} 0');
    has('eiok_events_total{metric="cc_unavailable",key="temporarily_unavailable"} 0');
    has('eiok_events_total{metric="cc_unavailable",key="failed"} 0');
    has('eiok_events_total{metric="unhandled_rejection",key=""} 0'); // Everything-is-OK#681
    // Everything-is-OK#967: what the rules that replaced hypercare read, from 0.
    assert.equal(HTTP_ROUTES.length, 16);
    for (const route of HTTP_ROUTES) has(`eiok_events_total{metric="http_5xx",key="${route}"} 0`);
    for (const kind of ['captions', 'build', 'home']) has(`eiok_events_total{metric="video_fail",key="${kind}"} 0`);
    has('eiok_events_total{metric="channel",key="unreadable"} 0');
    has('eiok_events_total{metric="play_fallback",key="build_failed"} 0');
    has('eiok_events_total{metric="play_fallback",key="build_timeout"} 0');
    has('eiok_events_total{metric="build",key="ok"} 0');
    has('eiok_events_total{metric="home",key="ready"} 0');
    has('eiok_jobs_pending 1');
    has('eiok_jobs_oldest_pending_seconds{reason="daily"} 0');
    has('eiok_jobs_oldest_pending_seconds{reason="other"} 600');
    has('eiok_worker_last_done_timestamp_seconds{runner="optiplex"} 1760970200');
    has('eiok_youtube_quota_units{day="2026-10-20"} 66');
    has('eiok_search_up 1');
    has('eiok_relay_workers_online 1');
    has('eiok_exporter_db_ok{db="monitor"} 1');
    // Privacy: no video IDs in the output.
    assert.doesNotMatch(text, /vid[A-D]/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('exporter: search 502s from 0, and the count once there are some', async () => {
  const f = fixtures();
  try {
    assert.match(await render({ metricsDb: f.metricsDb }), /^eiok_events_total\{metric="search_fail",key="502"\} 0$/m);
    const db = openMetricsDb(f.metricsDb);
    db.prepare('INSERT INTO daily (day, metric, key, value) VALUES (?, ?, ?, ?)').run('2026-10-20', 'search_fail', '502', 3);
    db.close();
    const text = await render({ metricsDb: f.metricsDb });
    assert.equal(text.match(/metric="search_fail",key="502"/g).length, 1, 'one series');
    assert.match(text, /^eiok_events_total\{metric="search_fail",key="502"\} 3$/m);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('exporter: the build cap comes from the running service, with the token, and only that number leaves', async () => {
  const seen = [];
  const answer = (cap) => async (url, opts) => {
    seen.push([url, opts?.headers?.authorization]);
    return { ok: true, json: async () => (String(url).endsWith('/healthz') ? { ok: true, workers: 1 } : { home: { cap: { builds: cap, mb: 1 }, recent: 'secret-video' } }) };
  };
  const opts = { metricsDb: '', monitorDb: '', healthUrl: 'http://x/healthz', opsUrl: 'http://x/ops/state', statsToken: 'tok-value' };
  const text = await render({ ...opts, fetchImpl: answer(60) });
  assert.match(text, /^eiok_home_today\{key="cap_builds"\} 60$/m);
  assert.match(await render({ ...opts, fetchImpl: answer(80) }), /^eiok_home_today\{key="cap_builds"\} 80$/m, 'follows the service');
  assert.deepEqual(seen[1], ['http://x/ops/state', 'Bearer tok-value']);
  assert.doesNotMatch(text, /secret-video|tok-value/);
  // No token, a service that is down or an /ops failure: left out, and the rest still answers.
  assert.doesNotMatch(await render({ ...opts, statsToken: '', fetchImpl: answer(60) }), /cap_builds/);
  assert.doesNotMatch(await render({ ...opts, fetchImpl: async () => { throw new Error('refused'); } }), /cap_builds/);
  const opsFails = async (url) => { if (String(url).endsWith('/healthz')) return { ok: true, json: async () => ({ ok: true }) }; throw new Error('timeout'); };
  const partial = await render({ ...opts, fetchImpl: opsFails });
  assert.match(partial, /^eiok_search_up 1$/m);
  assert.doesNotMatch(partial, /cap_builds/);
});

test('exporter: service memory from its cgroup, anon + swap without the page cache, and the live limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cgroup-'));
  try {
    const cg = join(dir, 'unit');
    mkdirSync(cg);
    // The real files' shape, from the Linode 2026-10-31.
    writeFileSync(join(cg, 'memory.stat'), 'anon 106799104\nfile 175042560\nkernel 1\nanon_thp 0\n');
    writeFileSync(join(cg, 'memory.swap.current'), '150007808\n');
    writeFileSync(join(cg, 'memory.max'), '419430400\n');
    const text = await render({ metricsDb: '', monitorDb: '', cgroupDir: cg });
    assert.match(text, /^eiok_service_memory_bytes\{kind="anon"\} 106799104$/m);
    assert.match(text, /^eiok_service_memory_bytes\{kind="swap"\} 150007808$/m);
    assert.match(text, /^eiok_service_memory_limit_bytes 419430400$/m);
    assert.doesNotMatch(text, /175042560/, 'no page cache');
    writeFileSync(join(cg, 'memory.max'), 'max\n');
    assert.doesNotMatch(await render({ metricsDb: '', monitorDb: '', cgroupDir: cg }), /eiok_service_memory_limit_bytes \d/, 'no limit: left out');
    assert.doesNotMatch(await render({ metricsDb: '', monitorDb: '', cgroupDir: join(dir, 'gone') }), /eiok_service_memory_bytes\{/, 'restarting: left out');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exporter: missing databases and a down search service still answer', async () => {
  const text = await render({ metricsDb: '/nope/metrics.db', monitorDb: '', healthUrl: 'http://x/healthz',
    fetchImpl: async () => { throw new Error('refused'); } });
  assert.match(text, /^eiok_exporter_db_ok\{db="metrics"\} 0$/m);
  assert.match(text, /^eiok_search_up 0$/m);
});

test('exporter: the backup gauge from the backup job\'s state file, left out before the first backup (#585)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-state-'));
  try {
    const path = join(dir, 'backup-state.json');
    assert.doesNotMatch(await render({ metricsDb: '', monitorDb: '', backupState: path }), /eiok_backup/, 'no file: left out');
    writeFileSync(path, '{not json');
    assert.doesNotMatch(await render({ metricsDb: '', monitorDb: '', backupState: path }), /eiok_backup/, 'unreadable: left out');
    writeFileSync(path, JSON.stringify({ lastDay: '2026-11-05', lastSuccessAt: '2026-11-06T07:31:02.500Z', lastSuccessMs: Date.parse('2026-11-06T07:31:02.500Z') }));
    const text = await render({ metricsDb: '', monitorDb: '', backupState: path });
    assert.match(text, /^eiok_backup_last_success_timestamp_seconds 1793950262$/m);
    assert.doesNotMatch(text, /2026-11-05/, 'the day is not a label');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Everything-is-OK#1124: production's home relay was off from 2026-11-25 21:22Z to 2026-12-03 02:25Z. The service
// writes home_today rows only while home is on, and the exporter exported the newest day's rows, so "Home relay today"
// read 11-25's 15 videos and 13,597 MB for eight days. Only today's (Chicago) rows are exported now.
test('exporter: home_today is today\'s rows only, never a past day\'s (Everything-is-OK#1124)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exporter-home-'));
  const metricsDb = join(dir, 'metrics.db');
  const db = openMetricsDb(metricsDb);
  try {
    const row = (day, key, value) => db.prepare('INSERT INTO gauges (day, metric, key, value, at) VALUES (?, ?, ?, ?, ?)')
      .run(day, 'home_today', key, value, Date.parse('2026-11-25T21:20:00Z'));
    // Production's last rows before the switch-off (/stats/export.csv, read 2026-12-03 02:31Z).
    for (const [k, v] of [['builds', 15], ['mb', 13597], ['workers', 1], ['cap_mb', 120000], ['cache_mb', 0], ['hour_mb', 5516], ['hour_builds', 2]]) row('2026-11-25', k, v);
    const homeLines = (text) => text.split('\n').filter((l) => l.startsWith('eiok_home_today{'));
    // 2026-12-03 02:20Z is 2026-12-02 in Chicago: the relay off, no row for that day.
    assert.deepEqual(homeLines(await render({ metricsDb, now: Date.parse('2026-12-03T02:20:00Z') })), [], 'a past day is not today');
    // The day change: yesterday's rows, and the minute or two before the service writes today's.
    for (const [k, v] of [['builds', 3], ['mb', 2100], ['workers', 1], ['cap_mb', 120000]]) row('2026-12-02', k, v);
    assert.deepEqual(homeLines(await render({ metricsDb, now: Date.parse('2026-12-03T06:00:30Z') })), [], 'just after Chicago midnight');
    // Today's rows are exported as written.
    const today = homeLines(await render({ metricsDb, now: Date.parse('2026-12-03T05:59:00Z') }));
    assert.deepEqual(today.sort(), ['eiok_home_today{key="builds"} 3', 'eiok_home_today{key="cap_mb"} 120000', 'eiok_home_today{key="mb"} 2100', 'eiok_home_today{key="workers"} 1']);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('exporter: eiok_home_enabled 0 or 1 from the running service, absent when its state can\'t be read (Everything-is-OK#1124)', async () => {
  const answer = (enabled) => async (url) => ({ ok: true, json: async () => (String(url).endsWith('/healthz') ? { ok: true, workers: 1 }
    : { home: { enabled, cap: { builds: 60, mb: 120000 }, today: { builds: 7, mb: 999 }, workers: ['optiplex'], recent: 'secret-video' } }) });
  const opts = { metricsDb: '', monitorDb: '', healthUrl: 'http://x/healthz', opsUrl: 'http://x/ops/state', statsToken: 'tok-value' };
  const off = await render({ ...opts, fetchImpl: answer(false) });
  assert.match(off, /^eiok_home_enabled 0$/m);
  assert.match(await render({ ...opts, fetchImpl: answer(true) }), /^eiok_home_enabled 1$/m);
  // Of the home part, only cap_builds and the boolean leave: not today's numbers, the workers or anything else.
  assert.deepEqual(off.split('\n').filter((l) => /^eiok_home_/.test(l)).sort(), ['eiok_home_enabled 0', 'eiok_home_today{key="cap_builds"} 60']);
  assert.doesNotMatch(off, /secret-video|tok-value|optiplex/);
  assert.doesNotMatch(await render({ ...opts, statsToken: '', fetchImpl: answer(true) }), /eiok_home_enabled/, 'no token');
  assert.doesNotMatch(await render({ ...opts, fetchImpl: async () => { throw new Error('refused'); } }), /eiok_home_enabled/, 'service down');
  const opsFails = async (url) => { if (String(url).endsWith('/healthz')) return { ok: true, json: async () => ({ ok: true }) }; throw new Error('timeout'); };
  assert.doesNotMatch(await render({ ...opts, fetchImpl: opsFails }), /eiok_home_enabled/, '/ops/state failed');
  const noHome = async (url) => ({ ok: true, json: async () => (String(url).endsWith('/healthz') ? { ok: true } : {}) });
  assert.doesNotMatch(await render({ ...opts, fetchImpl: noHome }), /eiok_home_enabled/, 'an answer without home');
});

test('exporter: eiok_tunelio_down 1 or 0 from the running service, absent when it is not a boolean or unread (Everything-is-OK#1167)', async () => {
  const answer = (down) => async (url) => ({ ok: true, json: async () => (String(url).endsWith('/healthz') ? { ok: true, workers: 1 }
    : { tunelio: { enabled: true, credits: 4321, pausedS: 17, down, downSince: '2026-10-20T14:00:00.000Z', failures: 2 }, recent: 'secret-video' }) });
  const opts = { metricsDb: '', monitorDb: '', healthUrl: 'http://x/healthz', opsUrl: 'http://x/ops/state', statsToken: 'tok-value' };
  const down = await render({ ...opts, fetchImpl: answer(true) });
  assert.match(down, /^eiok_tunelio_down 1$/m);
  assert.match(await render({ ...opts, fetchImpl: answer(false) }), /^eiok_tunelio_down 0$/m);
  // Only the boolean leaves the tunelio part of the answer.
  assert.doesNotMatch(down, /4321|downSince|2026-10-20T14|secret-video|tok-value|pausedS|failures/);
  for (const bad of [undefined, null, 1, 0, 'true']) assert.doesNotMatch(await render({ ...opts, fetchImpl: answer(bad) }), /eiok_tunelio_down/, String(bad));
  assert.doesNotMatch(await render({ ...opts, statsToken: '', fetchImpl: answer(true) }), /eiok_tunelio_down/, 'no token');
  assert.doesNotMatch(await render({ ...opts, fetchImpl: async () => { throw new Error('refused'); } }), /eiok_tunelio_down/, 'service down');
  const opsFails = async (url) => { if (String(url).endsWith('/healthz')) return { ok: true, json: async () => ({ ok: true }) }; throw new Error('timeout'); };
  assert.doesNotMatch(await render({ ...opts, fetchImpl: opsFails }), /eiok_tunelio_down/, '/ops/state failed');
  const noTunelio = async (url) => ({ ok: true, json: async () => (String(url).endsWith('/healthz') ? { ok: true } : {}) });
  assert.doesNotMatch(await render({ ...opts, fetchImpl: noTunelio }), /eiok_tunelio_down/, 'an answer without tunelio');
});

// Everything-is-OK#1153: the editor's loads leave as their own series, so a wrong classification (visitors' joins
// moving there) is a number someone can read: eiok_events_total{metric="editor",key="join"}.
test('exporter: the editor count leaves as its own series, by key, and the joins do not include it', async () => {
  const f = fixtures();
  try {
    const db = openMetricsDb(f.metricsDb);
    const put = db.prepare('INSERT INTO daily (day, metric, key, value) VALUES (?, ?, ?, ?)');
    for (const [k, v] of [['join', 4], ['search', 3], ['cc_list', 1]]) put.run('2026-10-20', 'editor', k, v);
    put.run('2026-10-20', 'join', '', 7);
    db.close();
    const text = await render({ metricsDb: f.metricsDb });
    for (const [k, v] of [['join', 4], ['search', 3], ['cc_list', 1]]) assert.match(text, new RegExp(`^eiok_events_total\\{metric="editor",key="${k}"\\} ${v}$`, 'm'));
    assert.match(text, /^eiok_events_total\{metric="join",key=""\} 7$/m);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
