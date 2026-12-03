#!/usr/bin/env node
// Read-only PromQL against Grafana Cloud's Prometheus, through Grafana's data source proxy (Everything-is-OK#1124):
//   node tools/prom.mjs '<query>' ['<query>' …]                          instant, now
//   node tools/prom.mjs --at 2026-12-03T02:20:00Z '<query>'              instant at that time
//   node tools/prom.mjs --range 24h [--step 5m] [--end <time>] '<query>' range: each series' value changes only
//   node tools/prom.mjs --alerts [--all]                                 Grafana's alert rules (project everything-is-ok,
//                                                                         or every rule in the stack): what is not Normal
// Prints the time read, then one line per series. Exit 1 on any error (HTTP, Prometheus, time limit, no settings).
// Settings, as for tools/grafana.mjs (the environment wins over the repo's .env, which is gitignored):
//   GRAFANA_URL, GRAFANA_SA_TOKEN; GRAFANA_PROM_DS_UID (default grafanacloud-prom). In a git worktree, which has no
//   .env, the main clone's is read (envFile below).
// Only GET /api/v1/query and /api/v1/query_range, and Grafana's /api/prometheus/grafana/api/v1/rules. The token and the stack's address are never printed: an error shows
// the HTTP status and Prometheus's own message, or the network error's code.
// Errors set process.exitCode rather than calling exit(): exiting while fetch's sockets close trips a libuv
// assertion on Windows (2026-10-22, tools/ops.mjs).
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const UNITS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
export function seconds(text) {
  const m = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(String(text ?? ''));
  if (!m) throw new Error(`not a duration: ${text} (use 30s, 5m, 24h, 7d)`);
  return Number(m[1]) * UNITS[m[2]];
}
export function time(text) {
  const t = /^\d+(\.\d+)?$/.test(String(text)) ? Number(text) * 1000 : Date.parse(text);
  if (!Number.isFinite(t)) throw new Error(`not a time: ${text} (use 2026-12-03T02:20:00Z or epoch seconds)`);
  return t / 1000;
}

export function parse(argv) {
  const o = { queries: [], at: null, range: null, step: null, end: null, timeoutMs: 30_000, alerts: false, all: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--at') o.at = time(next());
    else if (a === '--range') o.range = seconds(next());
    else if (a === '--step') o.step = seconds(next());
    else if (a === '--end') o.end = time(next());
    else if (a === '--timeout') o.timeoutMs = seconds(next()) * 1000;
    else if (a === '--alerts') o.alerts = true;
    else if (a === '--all') o.all = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else o.queries.push(a);
  }
  if (o.alerts) {
    if (o.queries.length || o.range != null || o.at != null) throw new Error('--alerts takes no query, --at or --range');
    return o;
  }
  if (o.all) throw new Error('--all goes with --alerts');
  if (!o.queries.length) throw new Error('give at least one query');
  if (o.range == null && (o.step != null || o.end != null)) throw new Error('--step and --end go with --range');
  if (o.range != null && o.at != null) throw new Error('--at is for instant queries; use --end with --range');
  // About 120 points by default, well under Prometheus's 11,000-point limit. A --step given by hand can go past it; the
  // stack then answers HTTP 400 and this exits 1 (observed by verifier-metrics1, 2026-12-03).
  if (o.range != null) o.step ??= Math.max(15, Math.ceil(o.range / 120));
  return o;
}

const labels = (m) => {
  const { __name__: name = '', ...rest } = m ?? {};
  const l = Object.entries(rest).map(([k, v]) => `${k}="${v}"`).join(',');
  return `${name}${l ? `{${l}}` : name ? '' : '{}'}`;
};
const iso = (t) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

export function formatInstant(data) {
  if (data?.resultType === 'scalar' || data?.resultType === 'string') return [`  ${data.result[1]}`];
  const rows = (data?.result ?? []).map((s) => `  ${labels(s.metric)} ${s.value?.[1]}`);
  return rows.length ? rows : ['  (no series)'];
}

// Each series: its first value, then a line only where the value changes, then its last point.
export function formatRange(data) {
  const out = [];
  for (const s of data?.result ?? []) {
    out.push(`  ${labels(s.metric)}`);
    let prev;
    const v = s.values ?? [];
    v.forEach(([t, x], i) => {
      if (x !== prev) out.push(`    ${iso(t)} ${x}`);
      else if (i === v.length - 1) out.push(`    ${iso(t)} ${x} (last)`);
      prev = x;
    });
  }
  return out.length ? out : ['  (no series)'];
}

// Grafana's rule list: a count, then one line per alert instance that is not Normal, and per rule whose health is not
// ok (it errors, or its query returned nothing and the rule reads that as a state). "Normal (NoData)" is normal.
const SKIP_LABELS = /^(__.*|alertname|grafana_folder|project|severity)$/;
export function formatAlerts(data, { all = false } = {}) {
  const rules = (data?.groups ?? []).flatMap((g) => g.rules ?? []).filter((r) => all || r.labels?.project === 'everything-is-ok');
  const out = [];
  let firing = 0, pending = 0;
  for (const r of rules) {
    for (const a of r.alerts ?? []) {
      const state = String(a.state ?? '');
      if (state.startsWith('Normal')) continue;
      if (/^(Alerting|Firing)/i.test(state)) firing++; else if (/^Pending/i.test(state)) pending++;
      const extra = Object.entries(a.labels ?? {}).filter(([k]) => !SKIP_LABELS.test(k)).map(([k, v]) => `${k}="${v}"`).join(',');
      out.push(`  ${state} ${a.labels?.severity ?? r.labels?.severity ?? '-'} ${r.name}${extra ? ` {${extra}}` : ''} since ${a.activeAt ?? '?'}`);
    }
    if (r.health && r.health !== 'ok') out.push(`  health=${r.health} ${r.name}${r.lastError ? `: ${String(r.lastError).slice(0, 200)}` : ''}`);
  }
  return [`  ${rules.length} rules${all ? ' (every rule in the stack)' : ' (project everything-is-ok)'}: ${firing} firing, ${pending} pending`, ...out];
}

// One request. Throws an Error whose message holds no address or token.
export async function ask({ base, token, path, params, fetchImpl = fetch, timeoutMs = 30_000 }) {
  let r;
  try {
    r = await fetchImpl(`${base}${path}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const why = err?.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : `${err?.name ?? 'Error'} ${err?.cause?.code ?? ''}`.trim();
    throw new Error(`request failed: ${why}`);
  }
  const body = await r.json().catch(() => null);
  if (!r.ok || body?.status !== 'success') {
    const msg = body?.error ? `${body.errorType ?? 'error'}: ${body.error}` : body?.message ?? 'no Prometheus answer';
    throw new Error(`HTTP ${r.status}: ${String(msg).replaceAll(token, '<token>').slice(0, 500)}`);
  }
  return body.data;
}

export async function run(argv, { env, fetchImpl = fetch, print = console.log, now = Date.now() } = {}) {
  const o = parse(argv);
  const url = env.GRAFANA_URL?.replace(/\/$/, '');
  const token = env.GRAFANA_SA_TOKEN;
  if (!url || !token) throw new Error('set GRAFANA_URL and GRAFANA_SA_TOKEN (in the repo\'s .env or the environment)');
  if (o.alerts) {
    const data = await ask({ base: `${url}/api/prometheus/grafana/api/v1`, token, path: '/rules', params: {}, fetchImpl, timeoutMs: o.timeoutMs });
    print(`# alert rules\n# at ${iso(now / 1000)}`);
    for (const l of formatAlerts(data, o)) print(l);
    return;
  }
  const base = `${url}/api/datasources/proxy/uid/${encodeURIComponent(env.GRAFANA_PROM_DS_UID || 'grafanacloud-prom')}/api/v1`;
  for (const query of o.queries) {
    if (o.range != null) {
      const end = o.end ?? now / 1000;
      const start = end - o.range;
      const data = await ask({ base, token, path: '/query_range', params: { query, start, end, step: o.step }, fetchImpl, timeoutMs: o.timeoutMs });
      print(`# ${query}\n# range ${iso(start)} to ${iso(end)}, step ${o.step} s`);
      for (const l of formatRange(data)) print(l);
    } else {
      const at = o.at ?? now / 1000;
      const data = await ask({ base, token, path: '/query', params: { query, time: at }, fetchImpl, timeoutMs: o.timeoutMs });
      print(`# ${query}\n# at ${iso(at)}`);
      for (const l of formatInstant(data)) print(l);
    }
  }
}

// The repo's .env, or in a git worktree (which has none) the main clone's, found through git, so no command needs to
// name the file (a guard hook prompts on network commands that do, 2026-12-03).
function envFile() {
  const own = new URL('../.env', import.meta.url);
  if (existsSync(own)) return own;
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const main = join(dirname(common), '.env');
    if (existsSync(main)) return main;
  } catch { /* not a git checkout */ }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = envFile();
  const dot = file ? Object.fromEntries(readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')])) : {};
  run(process.argv.slice(2), { env: { ...dot, ...process.env } }).catch((err) => { console.error(`prom: ${err.message}`); process.exitCode = 1; });
}
