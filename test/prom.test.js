import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, run, seconds } from '../tools/prom.mjs';

// tools/prom.mjs (Everything-is-OK#1124): read-only PromQL through Grafana. Offline: fetch is a fake.
const env = { GRAFANA_URL: 'https://stack-name.grafana.net/', GRAFANA_SA_TOKEN: 'glsa_secret' };
const NOW = Date.parse('2026-12-03T02:30:00Z');
const ok = (data) => async () => ({ ok: true, status: 200, json: async () => ({ status: 'success', data }) });

test('prom: an instant query, the time read and one line per series', async () => {
  const seen = [];
  const out = [];
  const fetchImpl = async (url, opts) => { seen.push([String(url), opts.headers.authorization]); return ok({ resultType: 'vector', result: [{ metric: { __name__: 'eiok_home_today', key: 'builds' }, value: [NOW / 1000, '0'] }] })(); };
  await run(['eiok_home_today{key="builds"}'], { env, fetchImpl, print: (l) => out.push(l), now: NOW });
  assert.deepEqual(out, ['# eiok_home_today{key="builds"}\n# at 2026-12-03T02:30:00Z', '  eiok_home_today{key="builds"} 0']);
  const u = new URL(seen[0][0]);
  assert.equal(u.pathname, '/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query');
  assert.equal(u.searchParams.get('time'), String(NOW / 1000));
  assert.equal(seen[0][1], 'Bearer glsa_secret');
});

test('prom: a range prints a series\' first value, each change, and its last point', async () => {
  const out = [];
  const t0 = NOW / 1000 - 300;
  const values = [[t0, '15'], [t0 + 60, '15'], [t0 + 120, '0'], [t0 + 180, '0'], [t0 + 240, '0']];
  let asked;
  const fetchImpl = async (url) => { asked = new URL(String(url)); return ok({ resultType: 'matrix', result: [{ metric: { key: 'mb' }, values }] })(); };
  await run(['--range', '5m', '--step', '1m', 'max by (key) (eiok_home_today)'], { env, fetchImpl, print: (l) => out.push(l), now: NOW });
  assert.equal(asked.pathname.endsWith('/query_range'), true);
  assert.deepEqual([asked.searchParams.get('start'), asked.searchParams.get('end'), asked.searchParams.get('step')], [String(t0), String(NOW / 1000), '60']);
  assert.deepEqual(out.slice(1), ['  {key="mb"}', '    2026-12-03T02:25:00Z 15', '    2026-12-03T02:27:00Z 0', '    2026-12-03T02:29:00Z 0 (last)']);
});

test('prom: errors throw with the status and Prometheus\'s message, never the address or the token', async () => {
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ status: 'error', errorType: 'bad_data', error: 'parse error' }) });
  await assert.rejects(run(['x('], { env, fetchImpl: bad, print() {} }), /^Error: HTTP 400: bad_data: parse error$/);
  const down = async () => { const e = new TypeError('fetch failed: getaddrinfo ENOTFOUND stack-name.grafana.net'); e.cause = { code: 'ENOTFOUND' }; throw e; };
  await assert.rejects(run(['up'], { env, fetchImpl: down, print() {} }), (err) => err.message === 'request failed: TypeError ENOTFOUND');
  const echo = async () => ({ ok: false, status: 401, json: async () => ({ message: 'invalid token glsa_secret' }) });
  await assert.rejects(run(['up'], { env, fetchImpl: echo, print() {} }), (err) => !err.message.includes('glsa_secret') && !err.message.includes('stack-name'));
  const slow = async (url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
  await assert.rejects(run(['--timeout', '1s', 'up'], { env, fetchImpl: slow, print() {} }), /no answer in 1 s/);
  await assert.rejects(run(['up'], { env: {}, fetchImpl: ok({}), print() {} }), /set GRAFANA_URL and GRAFANA_SA_TOKEN/);
});

test('prom: --alerts lists our rules that are not Normal, from Grafana\'s rules API', async () => {
  const data = { groups: [
    { name: 'everything-is-ok', rules: [
      { name: 'Linode sends nothing', labels: { project: 'everything-is-ok', severity: 'warning' }, health: 'ok', alerts: [{ state: 'Normal (NoData)', labels: {} }] },
      { name: 'Requests answered 5xx', labels: { project: 'everything-is-ok', severity: 'critical' }, health: 'ok',
        alerts: [{ state: 'Alerting', activeAt: '2026-12-03T02:00:00Z', labels: { alertname: 'x', project: 'everything-is-ok', severity: 'critical', route: 'ticket', __grafana_receiver__: 'r' } }] },
      { name: 'Disk almost full', labels: { project: 'everything-is-ok' }, health: 'error', lastError: 'boom', alerts: [] },
    ] },
    { name: 'AssertsHealth', rules: [{ name: 'asserts_up', labels: {}, health: 'ok', alerts: [{ state: 'Alerting', activeAt: '2026-11-16T11:12:40Z', labels: {} }] }] },
  ] };
  let asked;
  const out = [];
  await run(['--alerts'], { env, fetchImpl: async (url) => { asked = new URL(String(url)); return ok(data)(); }, print: (l) => out.push(l), now: NOW });
  assert.equal(asked.pathname, '/api/prometheus/grafana/api/v1/rules');
  assert.deepEqual(out.slice(1), ['  3 rules (project everything-is-ok): 1 firing, 0 pending',
    '  Alerting critical Requests answered 5xx {route="ticket"} since 2026-12-03T02:00:00Z', '  health=error Disk almost full: boom']);
  const all = [];
  await run(['--alerts', '--all'], { env, fetchImpl: ok(data), print: (l) => all.push(l), now: NOW });
  assert.match(all[1], /^ {2}4 rules \(every rule in the stack\): 2 firing/);
  assert.throws(() => parse(['--alerts', 'up']), /takes no query/);
  assert.throws(() => parse(['--all', 'up']), /goes with --alerts/);
});

test('prom: arguments', () => {
  assert.equal(seconds('24h'), 86400);
  assert.throws(() => seconds('1 day'), /not a duration/);
  assert.equal(parse(['--range', '24h', 'up']).step, 720, 'about 120 points');
  assert.equal(parse(['--at', '2026-12-03T02:20:00Z', 'up']).at, Date.parse('2026-12-03T02:20:00Z') / 1000);
  assert.throws(() => parse([]), /at least one query/);
  assert.throws(() => parse(['--step', '1m', 'up']), /go with --range/);
  assert.throws(() => parse(['--range', '1h', '--at', '2026-12-03T00:00:00Z', 'up']), /--at is for instant/);
  assert.throws(() => parse(['--bogus', 'up']), /unknown option/);
});
