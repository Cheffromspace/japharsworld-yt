import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as grafana from '../tools/grafana.mjs';
import { CHICAGO_HOUR, RETIRED_RULES, alertRules, contactPoint, dashboard, prodOnly, pushRule, tonight } from '../tools/grafana.mjs';
import { METRICS, OUTCOME_FAILS } from '../src/metrics.js';

// Staging (#160) sends the same metrics with env="staging": every selector of every query and rule leaves them out.
test('every dashboard query and alert rule excludes staging', () => {
  assert.equal(prodOnly('1 - max_over_time(eiok_search_up[5m])'), '1 - max_over_time(eiok_search_up{env!="staging"}[5m])');
  assert.equal(prodOnly('sum(eiok_slot_hidden * on(slot) (1 - eiok_slot_spare))'), 'sum(eiok_slot_hidden{env!="staging"} * on(slot) (1 - eiok_slot_spare{env!="staging"}))');
  assert.equal(prodOnly('max(node_time_seconds{host="optiplex"})'), 'max(node_time_seconds{env!="staging",host="optiplex"})');
  assert.equal(prodOnly('x{source="domain:eiok.cc"}'), 'x{source="domain:eiok.cc"}', 'label values are left alone');
  const exprs = [];
  const walk = (o) => { if (Array.isArray(o)) o.forEach(walk); else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) (k === 'expr' && typeof v === 'string' ? exprs.push(v) : walk(v)); };
  walk(dashboard()); walk(tonight()); walk(alertRules('ds'));
  assert.ok(exprs.length > 50, `${exprs.length} expressions`);
  for (const e of exprs) {
    for (const m of e.matchAll(/\b(?:eiok|probe|node)_[A-Za-z0-9_]+(\{[^}]*\})?/g)) assert.match(m[1] ?? '', /^\{env!="staging"/, e);
  }
});

// The owner is pinged on firing critical alerts only (2026-10-26); the ID comes from the local .env.
test('contact point: the mention only with an ID, only for firing critical alerts', () => {
  assert.equal(contactPoint('https://hook', undefined).settings.message, grafana.MESSAGE, 'no ID: the same text without the mention');
  const m = contactPoint('https://hook', '123456789012').settings.message;
  assert.match(m, /range \.Alerts\.Firing/);
  assert.match(m, /eq \.Labels\.severity "critical"/);
  assert.ok(m.endsWith(`{{ if $critical }}<@123456789012> {{ end }}${grafana.MESSAGE}`), 'the mention first, then the message');
  assert.throws(() => contactPoint('https://hook', '<@123>'), /user ID/);
  // The search service being down wakes the triage and the mention (owner, 2026-10-26).
  const sev = Object.fromEntries(alertRules('ds').map((r) => [r.uid, r.labels.severity]));
  for (const uid of ['eiok-search-down', 'eiok-public-down', 'eiok-short-down']) assert.equal(sev[uid], 'critical', uid);
  assert.equal(sev['eiok-linode-disk-80'], 'warning');
  // A full home cache (HOME_MAX_GB=12) is ~76 % of the Linode's /: 80 % warns, 88 % is critical; the renamed 70 % rule
  // is deleted on push, not left firing (2026-10-27).
  assert.equal(sev['eiok-linode-disk-88'], 'critical');
  const disk = Object.fromEntries(alertRules('ds').filter((r) => r.uid.startsWith('eiok-linode-disk')).map((r) => [r.uid, r.data[0].model.expr.match(/> ([\d.]+)$/)[1]]));
  assert.deepEqual(disk, { 'eiok-linode-disk-80': '0.8', 'eiok-linode-disk-88': '0.88' });
  for (const uid of RETIRED_RULES) assert.equal(sev[uid], undefined, uid);
});

// Owner, 2026-12-23: Grafana's own failed query looked like a critical security alert twice (12-09, 12-22). Only this rule
// keeps its last state on a query error; the others still say when Grafana can't read.
test('alert rules: a failed query keeps the security-change rule as it was, and still errors every other rule', () => {
  const rules = alertRules('ds');
  assert.deepEqual(rules.filter((r) => r.execErrState !== 'Error').map((r) => [r.uid, r.execErrState]), [['eiok-security-change', 'KeepLast']]);
  assert.match(rules.find((r) => r.uid === 'eiok-security-change').data[0].model.expr, /changes\(eiok_security_hash\{[^}]*\}\[15m\]\)/, 'looks back 15 minutes, so a change during a short failure still fires');
});

// Critical alerts in their own channel (world #195, owner 2026-10-26); without DISCORD_CRITICAL_WEBHOOK all go to one.
test('alert rules: critical ones go to the critical contact point when it is set, warnings stay', () => {
  const to = (o) => Object.fromEntries(alertRules('ds', o).map((r) => [r.uid, r.notification_settings.receiver]));
  const split = to({ critical: true });
  for (const uid of ['eiok-search-down', 'eiok-public-down', 'eiok-ssh-unknown-login', 'eiok-security-change', 'eiok-sshd-not-hardened', 'eiok-linode-disk-88']) {
    assert.equal(split[uid], 'Everything is OK Discord critical', uid);
  }
  assert.equal(split['eiok-linode-disk-80'], 'Everything is OK Discord');
  // The owner's answer (#246): the 7-day domain alert is a plain warning (no ping, no triage). The Channels outage is
  // eiok-channels-down since 2026-12-27, under a new uid; the old rule stays retired.
  const sev = Object.fromEntries(alertRules('ds').map((r) => [r.uid, r.labels.severity]));
  assert.equal(sev['eiok-channels-mass-down'], undefined);
  assert.equal(sev['eiok-domain-expiry-urgent'], 'warning');
  assert.equal(split['eiok-domain-expiry-urgent'], 'Everything is OK Discord');
  assert.equal(sev['eiok-domain-expiry-critical'], 'critical');
  assert.equal(split['eiok-domain-expiry-critical'], 'Everything is OK Discord critical', 'the last 48 hours: the critical channel');
  assert.deepEqual(new Set(Object.values(to())), new Set(['Everything is OK Discord']), 'unset: one channel, as before');
  assert.equal(contactPoint('https://hook', '123456789012', 'Everything is OK Discord critical').name, 'Everything is OK Discord critical');
});

// Every rule's condition is "A > 0" (tools/grafana.mjs rule()), so an expression must be positive when it fires. A
// trailing "< n" filter keeps the series but leaves its value at or under n (0 for "up < 1": never fired, 2026-10-26).
test('alert rules: every expression is positive when it fires (no trailing < or == filter)', () => {
  const rules = alertRules('ds');
  assert.ok(rules.length > 20);
  for (const r of rules) {
    const expr = r.data[0].model.expr;
    assert.doesNotMatch(expr, /(<=?|==)\s*-?[\d.e]+\s*$/, `${r.uid}: ${expr}`);
    assert.equal(r.data[1].model.conditions[0].evaluator.type, 'gt');
    // eiok-channels-down compares its plain count, so that the summary and the firing test read the same number.
    assert.deepEqual(r.data[1].model.conditions[0].evaluator.params, [{ 'eiok-channels-down': 4, 'eiok-tunelio-down': 30 }[r.uid] ?? 0], r.uid);
    // With noData = Alerting a filter ("> 600") empties the result when healthy, and the rule fires then
    // (2026-10-26: "security counters stale" fired while they were 60 s old). The value itself must carry it.
    if (r.noDataState === 'Alerting') assert.doesNotMatch(expr, /(>=?|<=?|==|!=)\s*-?[\d.e*\s]+$/, `${r.uid}: ${expr}`);
  }
});

// Capacity alerts (2026-10-31): limits come from what the service reports, never a number written into a rule.
test('alert rules: capacity rules are ratios of reported limits, and the credit pace uses the renewal the poller reports', () => {
  const expr = Object.fromEntries(alertRules('ds').map((r) => [r.uid, r.data[0].model.expr]));
  const summary = Object.fromEntries(alertRules('ds').map((r) => [r.uid, r.annotations.summary]));
  assert.match(expr['eiok-home-builds'], /key="builds"\}\) \/ max\(eiok_home_today\{env!="staging",key="cap_builds"\}\) >= 0\.9$/);
  assert.match(expr['eiok-home-cap'], /key="mb"\}\) \/ max\(eiok_home_today\{env!="staging",key="cap_mb"\}\) >= 0\.75$/);
  assert.match(expr['eiok-service-memory'], /kind=~"anon\|swap"\}\) \/ max\(eiok_service_memory_limit_bytes\{env!="staging"\}\) > 0\.8$/);
  assert.match(expr['eiok-credits-pace'], /metric="days_to_renewal"/);
  assert.doesNotMatch(expr['eiok-credits-pace'], /days_in_month|day_of_month/);
  assert.doesNotMatch(summary['eiok-credits-pace'], /on the 1st/);
  assert.match(expr['eiok-linode-cpu'], /host="linode",mode="idle"/);
  assert.match(expr['eiok-search-502'], /metric="search_fail",key="502"/);
  for (const need of ['key="cap_builds"', 'eiok_service_memory_limit_bytes', 'metric="days_to_renewal"']) assert.ok(expr['eiok-alert-inputs-missing'].includes(need), need);
});

// Owner, 2026-12-27: "Alerts are very noisy there's a lot of text. I want to know what's down and why it matters."
test('compact alerts: the message has the mark, the title and the summary, and no values, labels or links', () => {
  const { settings } = contactPoint('https://hook', '123456789012');
  assert.doesNotMatch(settings.message, /default\.message|__text|\.Values|ValueString|GeneratorURL|SilenceURL|DashboardURL|PanelURL|SortedPairs|https?:/);
  assert.deepEqual([...new Set([...settings.message.matchAll(/\.Labels\.(\w+)/g)].map((m) => m[1]))].sort(), ['alertname', 'rulename', 'severity']);
  assert.match(settings.message, /🔴 \*\*\{\{ \$t \}\}\*\*/);
  assert.match(settings.message, /🟢 \*\*\{\{ \$t \}\}\*\*: back to normal after /);
  assert.match(settings.message, /and \{\{ len \(slice \.Alerts\.Firing 5\) \}\} more/, 'the cap is said');
  assert.match(settings.message, /DatasourceError/, 'a failed query is not told as the outage itself');
  // Grafana's notifier always adds an embed; its title would otherwise repeat the alert, the folder and the labels.
  assert.equal(settings.title, 'Open in Grafana');
  assert.equal(settings.use_embed_description, undefined, 'the text in the embed would stop the ping');
});

test('compact alerts: every summary is short and plain, and what to look at is kept apart', () => {
  const rules = alertRules('ds');
  assert.equal(rules.length, 51);
  for (const r of rules) {
    const { summary, look } = r.annotations;
    // As it reads: one side of the only if/else, about 12 characters for each value.
    const text = summary.replace(/\{\{ if .*?\{\{ end \}\}/, 'yt.japharsworld.com').replace(/\{\{.*?\}\}/g, 'x'.repeat(12));
    assert.ok(text.length <= 200, `${r.uid}: ${text.length} characters`);
    assert.doesNotMatch(text, /`|eiok_|ops\.mjs|journalctl|\b(panel|dashboard|row)\b|[A-Z]+_[A-Z]+|https?:|owner/i, r.uid);
    assert.match(text, /[.]$/, r.uid);
    assert.ok(look, `${r.uid}: where to look`);
  }
  // These say what kind of alert it is in the first word.
  for (const r of rules) assert.equal(r.annotations.summary.startsWith('SECURITY: '), ['eiok-ssh-unknown-login', 'eiok-security-change', 'eiok-sshd-not-hardened'].includes(r.uid), r.uid);
  // The label that says which one it is stays in the text.
  const by = Object.fromEntries(rules.map((r) => [r.uid, r.annotations.summary]));
  for (const [uid, label] of [['eiok-security-change', 'item'], ['eiok-unit-restarted', 'name'], ['eiok-unit-restarted', 'host'], ['eiok-linode-unit-down', 'name'], ['eiok-disk-low', 'host'],
    ['eiok-tester-report', 'kind'], ['eiok-server-errors', 'key'], ['eiok-cert-expiry', 'job'], ['eiok-domain-expiry', 'source'], ['eiok-domain-expiry-critical', 'source']]) assert.ok(by[uid].includes(`$labels.${label}`), `${uid} ${label}`);
});

test('security channel: the three security rules go there when it is set, still critical; without it nothing moves', () => {
  const three = ['eiok-ssh-unknown-login', 'eiok-security-change', 'eiok-sshd-not-hardened'];
  const to = (o) => Object.fromEntries(alertRules('ds', o).map((r) => [r.uid, r.notification_settings.receiver]));
  const without = to({ critical: true }), withIt = to({ critical: true, security: true });
  assert.deepEqual(Object.keys(withIt).filter((u) => withIt[u] !== without[u]).sort(), [...three].sort());
  for (const uid of three) {
    assert.equal(withIt[uid], 'Everything is OK Discord security', uid);
    assert.equal(without[uid], 'Everything is OK Discord critical', uid);
    assert.equal(to({ security: true })[uid], 'Everything is OK Discord security', `${uid} without a critical channel`);
    assert.equal(alertRules('ds', { security: true }).find((r) => r.uid === uid).labels.severity, 'critical', uid);
  }
  const points = grafana.contactPoints({ GRAFANA_DISCORD_WEBHOOK: 'https://a', DISCORD_CRITICAL_WEBHOOK: 'https://b', SECURITY_AUDIT_DISCORD_WEBHOOK: 'https://c', GRAFANA_DISCORD_MENTION: '123456789012' });
  assert.deepEqual(points.map((p) => [p.name, p.settings.url]), [['Everything is OK Discord', 'https://a'], ['Everything is OK Discord critical', 'https://b'], ['Everything is OK Discord security', 'https://c']]);
  for (const p of points) assert.match(p.settings.message, /<@123456789012>/, `${p.name} pings on critical`);
  assert.deepEqual(grafana.contactPoints({ GRAFANA_DISCORD_WEBHOOK: 'https://a' }).map((p) => p.name), ['Everything is OK Discord']);
});

// Owner, 2026-12-27: 5 or more channels down starts a research session, which matches this uid, and "can cool down for 24
// hours at least".
test('eiok-channels-down: the dashboard\'s count, 5 or more for 30 minutes, held and repeated at most daily', () => {
  const r = alertRules('ds').find((x) => x.uid === 'eiok-channels-down');
  assert.ok(r, 'the rule exists');
  const tiles = [];
  const walk = (o) => { if (Array.isArray(o)) o.forEach(walk); else if (o && typeof o === 'object') { if (o.title === 'Channels hidden') tiles.push(o); Object.values(o).forEach(walk); } };
  walk(dashboard());
  assert.equal(r.data[0].model.expr, tiles[0].targets[0].expr, 'counts what the "Channels hidden" stat shows: no spares, retired or owner-hidden slots');
  assert.deepEqual(r.data[1].model.conditions[0].evaluator, { type: 'gt', params: [4] });
  assert.equal(r.for, '30m');
  assert.equal(r.labels.severity, 'warning');
  assert.equal(r.keep_firing_for, '24h');
  assert.equal(r.notification_settings.repeat_interval, '24h');
  assert.match(r.title, /5 or more/);
  assert.match(r.annotations.summary, /^\{\{ printf "%\.0f" \$values\.A\.Value \}\} Channels /, 'says how many');
  const others = alertRules('ds').filter((x) => x.uid !== r.uid);
  assert.ok(others.every((x) => !('keep_firing_for' in x) && !('repeat_interval' in x.notification_settings)), 'only this rule');
});

// World #248: the "Tonight" board, its own dashboard, soft colours, counts only.
test('tonight: its own dashboard, refresh 1 min, the last 12 h in Chicago time, no alarm red', () => {
  const d = tonight();
  assert.equal(d.uid, 'everything-is-ok-tonight');
  assert.notEqual(d.uid, dashboard().uid);
  assert.deepEqual([d.refresh, d.time.from, d.timezone], ['1m', 'now-12h', 'America/Chicago']);
  const text = JSON.stringify(d);
  assert.doesNotMatch(text, /#f7768e|"red"/i, 'no red');
  const ids = d.panels.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  const vibe = d.panels.find((p) => p.title === 'The vibe');
  assert.deepEqual(vibe.fieldConfig.defaults.mappings.map((m) => m.type), ['value', 'range', 'range'], 'quiet 0, cozy 1-3, lively 4+');
  // Only the existing aggregates: events_total keys, the VRChat poll, the hourly shard rows.
  for (const m of text.matchAll(/(eiok_[a-z_]+)/g)) assert.ok(['eiok_events_total', 'eiok_poll', 'eiok_shard_active_hours_total'].includes(m[1]), m[1]);
});

// Graph lines in the Tokyo Night palette, a colour per line by meaning (owner, 2026-11-17, #868).
const lineColour = (p) => Object.fromEntries(p.fieldConfig.overrides.filter((o) => o.properties.some((x) => x.id === 'color'))
  .map((o) => [o.matcher.options, o.properties.find((x) => x.id === 'color').value.fixedColor]));
const graphs = () => dashboard().panels.filter((p) => p.type === 'timeseries');
const { KEYS = {}, LINE = { bad: [], warn: [], ok: [], neutral: [] }, meaningOf = () => 'neutral' } = grafana;   // older builds lack them

// From the built dashboard alone: what the owner sees.
test('graph lines: failures red, the freeze signal a colour of its own, and every graph in Tokyo Night shades by default', () => {
  const byTitle = (t) => lineColour(graphs().find((p) => p.title === t));
  assert.equal(byTitle('Start-up problems (per 3 h)')['failed builds'], '#db4b4b');
  assert.equal(byTitle('Start-up problems (per 3 h)')['player timeouts (got youtube.com)'], '#f7768e');
  const adaptive = byTitle('Adaptive steps and Quest tickets (per 6 h)');
  const freeze = adaptive.reload_after_upgrade;
  assert.ok(freeze, 'reload_after_upgrade has a colour');
  assert.deepEqual(Object.entries(adaptive).filter(([, c]) => c === freeze).map(([n]) => n), ['reload_after_upgrade']);
  assert.ok(['#e0af68', '#ff9e64'].includes(freeze), `the freeze signal wears a warning colour, not ${freeze}`);
  assert.equal(byTitle('Flash checks (per 6 h)').pass, '#9ece6a');
  for (const p of graphs()) assert.equal(p.fieldConfig.defaults.color?.fixedColor, '#7aa2f7', p.title);
});

test('graph lines: the key lists match the key checks in src/metrics.js, so a new key needs a colour', () => {
  // src/metrics.js keeps its keys in oneOf(...) closures; read the literal lists from its text (src/ stays untouched).
  const text = readFileSync(new URL('../src/metrics.js', import.meta.url), 'utf8');
  const listed = {};
  for (const m of text.matchAll(/^ {2}(\w+): \['(?:daily|gauge|hourly)', oneOf\(([^)]*)\)\]/gm)) {
    if (!m[2].includes('...')) listed[m[1]] = [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  }
  const fromMetrics = ['play_route', 'play_fallback', 'adaptive', 'ticket_client', 'home', 'home_why', 'credits', 'build_route', 'search_source',
    'cc_via', 'cc_outcome', 'cc_words', 'cc_unavailable', 'play_platform'];
  for (const k of fromMetrics) assert.deepEqual(KEYS[k], listed[k], k);
  for (const k of [...KEYS.yt_refusal, ...KEYS.quality_pick]) assert.ok(METRICS.yt_refusal[1](k) || METRICS.quality_pick[1](k), k);
  assert.equal(KEYS.yt_refusal.length, 18);
  assert.deepEqual(KEYS.outcome, [...OUTCOME_FAILS, 'left']);
  // The probe's sources, from src/probe.js: tunelio:<format> for both formats and tunelio:pair<n> per pair quality.
  const probe = readFileSync(new URL('../src/probe.js', import.meta.url), 'utf8');
  const formats = probe.match(/const format = n % 2 \? '(\w+)' : '(\w+)'/).slice(1);
  const pairs = [...probe.match(/pairQualities = \[([^\]]*)\]/)[1].matchAll(/'(\d+)p'/g)].map((x) => x[1]);
  // Every tunelio: source literal in probe.js's code is one of these two, so a source under a new name fails here.
  const code = probe.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.deepEqual([...code.matchAll(/(['"`])tunelio:[^'"`]*\1/g)].map((m) => m[0]), ['`tunelio:${format}`', '`tunelio:pair${Number.parseInt(q, 10)}`']);
  assert.deepEqual([...KEYS.probe].sort(), [...formats.map((f) => `tunelio:${f}`), ...pairs.map((q) => `tunelio:pair${q}`)].sort());
  // Every metric a graph splits by key is one of those lists.
  for (const p of graphs()) {
    for (const t of p.targets) {
      const m = t.expr.match(/sum by \(key\) \(increase\(eiok_events_total\{[^}]*metric="(\w+)"/);
      if (m) assert.ok(KEYS[m[1]], `${p.title}: ${m[1]}`);
    }
  }
});

test('graph lines: every line has a palette colour by meaning; colours repeat only between neutral lines (past 18 lines, within a kind)', () => {
  const palette = [...LINE.bad, ...LINE.warn, ...LINE.ok, ...LINE.neutral];
  assert.equal(new Set(palette).size, 18);
  // The meaning colours, written out here so a colour moved between families fails: red, red1, magenta2; yellow,
  // orange; green, green1, green2, teal (green2 is a green in the project palette, verifier round 1).
  const MEANING_HEXES = ['#f7768e', '#db4b4b', '#ff007c', '#e0af68', '#ff9e64', '#9ece6a', '#73daca', '#41a6b5', '#1abc9c'];
  assert.deepEqual([...LINE.bad, ...LINE.warn, ...LINE.ok].sort(), [...MEANING_HEXES].sort());
  assert.deepEqual(LINE.neutral.filter((c) => MEANING_HEXES.includes(c)), [], 'no meaning colour among the neutrals');
  let lines = 0;
  for (const p of graphs()) {
    assert.deepEqual(p.fieldConfig.defaults.color, { mode: 'shades', fixedColor: '#7aa2f7' }, `${p.title}: unlisted lines in shades of INK`);
    const c = lineColour(p);
    lines += Object.keys(c).length;
    // Every legend is coloured: a fixed name, or a template with its values listed (the one exception has two labels).
    // A name counts for a template only if no fixed legend or other template of the panel claims it, so a bare
    // '{{key}}' with no names list fails.
    const legends = p.targets.map((t) => t.legendFormat);
    const fits = (n, legend) => {
      if (!legend.includes('{{')) return n === legend;
      const [pre, post = ''] = legend.split(/\{\{\w+\}\}/);
      return (n.startsWith(pre) && n.endsWith(post)) || (n.startsWith('^.*') && n.endsWith(`${post}$`));
    };
    for (const legend of legends) {
      if (legend === '{{host}} {{name}}') continue;
      const others = legends.filter((x) => x !== legend && (!x.includes('{{') || x.replace(/\{\{\w+\}\}/, '') !== ''));
      assert.ok(Object.keys(c).some((n) => fits(n, legend) && !others.some((x) => fits(n, x))), `${p.title}: ${legend} has no coloured line`);
    }
    for (const [name, colour] of Object.entries(c)) {
      assert.ok(palette.includes(colour), `${p.title}: ${name} ${colour}`);
      const m = meaningOf(name);
      if (m === 'neutral') assert.ok(LINE.neutral.includes(colour) && !MEANING_HEXES.includes(colour), `${p.title}: neutral ${name} took a meaning colour`);
      else assert.ok([...LINE[m], ...LINE.neutral].includes(colour), `${p.title}: ${m} ${name} took another meaning's colour`);
    }
    // Repeats: in up to 18 lines only between neutral lines; past 18, a meaning line shares only with its own kind.
    const entries = Object.entries(c);
    for (const [name, colour] of entries) {
      const sharers = entries.filter(([n, x]) => n !== name && x === colour).map(([n]) => n);
      if (!sharers.length || meaningOf(name) === 'neutral' && sharers.every((n) => meaningOf(n) === 'neutral')) continue;
      assert.ok(entries.length > 18 && sharers.every((n) => meaningOf(n) === meaningOf(name)), `${p.title}: ${name} shares ${colour} with ${sharers}`);
    }
  }
  assert.ok(lines > 150, `${lines} coloured lines`);
  // p50 and p95: the same pair on every panel.
  for (const p of graphs()) {
    const c = lineColour(p);
    if (c.p50) assert.deepEqual([c.p50, c.p95], ['#7aa2f7', '#bb9af7'], p.title);
  }
  const ttff = lineColour(graphs().find((p) => p.title === 'Time to first frame, visitors'));
  assert.deepEqual([ttff['p50 pc'], ttff['p95 pc'], ttff['p50 android'], ttff['p95 android']], ['#7aa2f7', '#bb9af7', '#7dcfff', '#c0caf5']);
  // Meanings, including the names that would mislead a plain word match.
  assert.equal(meaningOf('failed builds'), 'bad');
  assert.equal(meaningOf('resolver fast-fails (normal while building)'), 'neutral');
  assert.equal(meaningOf('fallback: build_failed'), 'warn');
  assert.equal(meaningOf('unavailable: no_captions'), 'neutral');
  assert.equal(meaningOf('unavailable: failed'), 'bad');
  assert.equal(meaningOf('pass'), 'ok');
  assert.equal(meaningOf('home:bot'), 'neutral');
  assert.equal(meaningOf('why: cap'), 'warn');
  assert.equal(meaningOf('cap videos'), 'neutral');
  // Tonight's one time series keeps its own Blue-Purple scheme, with no per-line colours.
  const curve = tonight().panels.find((p) => p.type === 'timeseries');
  assert.deepEqual([curve.fieldConfig.defaults.color, curve.fieldConfig.overrides], [{ mode: 'continuous-BlPu' }, []]);
});

// Stats with no state are quiet tiles on the Tokyo Night surface (owner, 2026-11-17, #866); every stat with a state
// colour keeps its gradient fill, and Tonight's tiles keep theirs.
test('stats: the four no-state tiles are solid #24283b, every other stat keeps its fill', () => {
  const stats = (d) => d.panels.filter((p) => p.type === 'stat');
  const main = stats(dashboard());
  const quiet = main.filter((p) => p.options.colorMode === 'background_solid');
  assert.deepEqual(quiet.map((p) => p.title), ['In the world now', 'Total visits (production)', 'Favorites (production)', 'Home relay today']);
  for (const p of quiet) assert.deepEqual(p.fieldConfig.defaults.thresholds.steps, [{ color: '#24283b', value: null }], p.title);
  for (const p of main.filter((x) => !quiet.includes(x))) {
    assert.equal(p.options.colorMode, 'background', p.title);
    assert.ok(p.fieldConfig.defaults.thresholds.steps.some((s) => s.color !== '#24283b'), p.title);
  }
  const night = Object.fromEntries(stats(tonight()).map((p) => [p.title, p.options.colorMode]));
  assert.deepEqual(night, { 'People here': 'background', Rooms: 'background', 'Warmth, this range': 'background', 'Here lately': 'background_solid', 'Search languages': 'background_solid' });
});

// PromQL knows only UTC: "Stayed past 03:00" computes Chicago's hour with the US summer-time rule (#248). The same rule
// in JS, against Intl's America/Chicago, at every hour that can fall in the window (UTC 08–12) for two years.
test('tonight: Chicago hour follows summer and winter time (the 03:00–06:00 window)', () => {
  const late = tonight().panels.find((p) => p.title === 'Stayed past 03:00');
  assert.ok(late.targets[0].expr.includes('>= 3') && late.targets[0].expr.includes('< 6'));
  assert.match(CHICAGO_HOUR, /month\(\) == 3 and \(day_of_month\(\) - day_of_week\(\)\) >= 8/);
  assert.match(CHICAGO_HOUR, /month\(\) == 11 and \(day_of_month\(\) - day_of_week\(\)\) <= 0/);
  const promql = (d) => {
    const m = d.getUTCMonth() + 1, sunday = d.getUTCDate() - d.getUTCDay();
    const dst = (m > 3 && m < 11) || (m === 3 && sunday >= 8) || (m === 11 && sunday <= 0);
    return (d.getUTCHours() + 18 + (dst ? 1 : 0)) % 24;
  };
  const real = (d) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(d));
  for (let t = Date.UTC(2026, 0, 1, 8); t < Date.UTC(2028, 0, 1); t += 3600_000) {
    const d = new Date(t);
    if (d.getUTCHours() < 8 || d.getUTCHours() > 12) continue;
    assert.equal(promql(d), real(d), d.toISOString());
  }
});

// #248: heat as lit flame slots; one square per language, lit by joins or searches in the selected range.
test('tonight: heat shows as that many flames, and join languages as squares coloured by count', () => {
  const d = tonight();
  const heat = d.panels.find((p) => p.title === 'Heat');
  // Canvas: seven flame slots, slot k lit (Tokyo Night orange) when heat >= k, dim otherwise; above 7, the number.
  assert.equal(heat.type, 'canvas');
  assert.deepEqual(heat.targets.slice(0, 7).map((t) => t.expr.match(/>= bool (\d)$/)[1]), ['1', '2', '3', '4', '5', '6', '7']);
  assert.ok(heat.targets.every((t) => t.expr.includes('metric="heat"')));
  const flames = heat.options.root.elements.filter((e) => e.type === 'icon');
  assert.equal(flames.length, 7);
  const over = heat.options.root.elements.find((e) => e.name === 'over');
  assert.equal(over.config.text.field, 'heat');
  const steps = heat.fieldConfig.overrides.find((o) => o.matcher.options === 'heat').properties[0].value.steps;
  assert.deepEqual(steps.map((x) => [x.color, x.value]), [['transparent', null], ['#ff9e64', 8]], 'the number only above 7');
  for (const e of flames) assert.equal(e.config.path.fixed, 'https://cheffromspace.github.io/japharsworld-yt/icons/flame.svg');
  assert.deepEqual(heat.fieldConfig.overrides[0].properties[0].value.steps.map((x) => x.color), ['#414868', '#ff9e64']);
  // A fixed grid of all 16 languages (Grafana stretches a lone tile), dark when none, lit by count.
  for (const [title, metric] of [['Here lately', 'join_lang'], ['Search languages', 'search_lang']]) {
    const sq = d.panels.find((p) => p.title === title);
    assert.equal(sq.targets.length, 16, title);
    assert.deepEqual(sq.targets.map((x) => x.legendFormat).slice(0, 3), ['en', 'fr', 'es']);
    for (const x of sq.targets) assert.ok(x.expr.includes(`metric="${metric}",key="${x.legendFormat}"}[$__range]`) && x.expr.endsWith('or vector(0)'), x.expr);
    assert.equal(sq.options.textMode, 'name');
    assert.equal(sq.options.colorMode, 'background_solid');
    assert.deepEqual(sq.fieldConfig.defaults.thresholds.steps.map((x) => [x.color, x.value]), [['#24283b', null], ['#414868', 1], ['#7aa2f7', 2], ['#bb9af7', 4]]);
  }
  assert.match(d.panels.find((p) => p.title === 'Here lately').description, /arrivals, not who is still here/);
  assert.ok(d.panels.some((p) => p.title === 'Search languages'));
});

// Icons, not emoji (#248): the vibe, heat and stayed-past-03:00 tiles draw the Pages icons (docs/icons) in the palette.
test('tonight: Tokyo Night line icons from Pages instead of system-coloured emoji', () => {
  const d = tonight();
  const vibe = d.panels.find((p) => p.title === 'The vibe');
  assert.deepEqual(vibe.options.root.elements.filter((e) => e.type === 'icon').map((e) => e.config.path.fixed.split('/').pop()), ['moon.svg', 'cup.svg', 'sparkle.svg']);
  const colour = (p, name) => p.fieldConfig.overrides.find((o) => o.matcher.options === name).properties[0].value.steps.at(-1).color;
  assert.deepEqual(['quiet', 'cozy', 'lively'].map((n) => colour(vibe, n)), ['#565f89', '#e0af68', '#bb9af7']);
  const late = d.panels.find((p) => p.title === 'Stayed past 03:00');
  assert.equal(late.options.root.elements[0].config.path.fixed.split('/').pop(), 'zzz.svg');
  assert.equal(colour(late, 'late'), '#7aa2f7');
  assert.doesNotMatch(JSON.stringify(d), /\u{1F319}|☕|✨|\u{1F525}|\u{1F4A4}/u, 'no emoji left');
  for (const f of ['moon', 'cup', 'sparkle', 'flame', 'zzz']) {
    assert.match(readFileSync(new URL(`../docs/icons/${f}.svg`, import.meta.url), 'utf8'), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24" fill="none" stroke=/, f);
  }
});

test('release and deploy markers are off by default, with their toggles available', () => {
  const list = dashboard().annotations.list.filter((a) => !a.builtIn);
  assert.deepEqual(list.map((a) => a.name), ['World uploads', 'GitHub releases', 'Deploys']);
  assert.ok(list.every((a) => a.enable === false && !a.hide));
});

// World #428: both rules are positive when they fire (the condition is A > 0), and neither sees staging.
test('eiok-captions-empty and eiok-poller-stale: the thresholds, the input check, prod only', () => {
  const rules = Object.fromEntries(alertRules('ds').map((r) => [r.uid, r]));
  const expr = (uid) => rules[uid].data[0].model.expr;
  const cap = expr('eiok-captions-empty');
  assert.match(cap, /key="none"\}\[6h\]\)\) >= 5 unless on\(\) /);
  assert.match(cap, /key="tracks"\}\[6h\]\)\) >= 0\.5$/);
  assert.equal(rules['eiok-captions-empty'].labels.severity, 'warning');
  assert.match(expr('eiok-poller-stale'), /^time\(\) - max\(eiok_poll_timestamp_seconds\{env!="staging",source="tunelio_plan"\}\) - 3600$/);
  assert.equal(rules['eiok-poller-stale'].for, '5m');
  assert.ok(expr('eiok-alert-inputs-missing').includes('metric="cc_outcome",key="none"'));
});

// The sources all throwing never reaches cc_outcome (test/captionchain.test.js pins the reason this reads). Since
// Everything-is-OK#967 it reads different videos (video_fail captions: the server counts a video once per 6 h when a
// request got temporarily_unavailable or failed, not list_unavailable or no_captions; test/videofail.test.js).
test('eiok-captions-failing: 3 different videos in 6 h whose caption requests got none', () => {
  const r = alertRules('ds').find((x) => x.uid === 'eiok-captions-failing');
  const e = r.data[0].model.expr;
  assert.equal(e, 'sum(increase(eiok_events_total{env!="staging",metric="video_fail",key="captions"}[6h])) >= 3');
  assert.match(readFileSync(new URL('../src/server.js', import.meta.url), 'utf8'), /if \(!c\.available && c\.reason === 'temporarily_unavailable'\) videoFails\.count\('captions', last\.videoId\);/);
  assert.equal(r.labels.severity, 'warning');
});

// push-rule (2026-11-03): one alert rule only, never the dashboards, contact points or other rules.
test('push-rule sends only that rule to the alert-rules API, and --dry-run sends nothing', async () => {
  const calls = [];
  const call = async (path, { method = 'GET', body } = {}) => {
    calls.push([method, path, body?.uid ?? null]);
    if (path.startsWith('/api/datasources/')) return { uid: 'prom-x' };
    if (method === 'PUT') throw Object.assign(new Error('not found'), { status: 404 }); // a new rule: POST next
    if (path === '/api/v1/provisioning/alert-rules/eiok-spend-rate') return { uid: 'eiok-spend-rate', title: 'T', data: [{ model: { expr: 'e' } }] };
    if (path === '/api/prometheus/grafana/api/v1/rules') return { data: { groups: [{ rules: [{ uid: 'eiok-spend-rate', state: 'inactive', health: 'ok' }] }] } };
    return {};
  };
  const dry = await pushRule('eiok-spend-rate', { dryRun: true, call });
  assert.deepEqual(calls, [], 'dry run: no call at all');
  assert.equal(dry.request.method, 'PUT');
  assert.equal(dry.request.path, '/api/v1/provisioning/alert-rules/eiok-spend-rate');
  assert.equal(dry.request.body.uid, 'eiok-spend-rate');

  const r = await pushRule('eiok-spend-rate', { call });
  const writes = calls.filter(([m]) => m !== 'GET');
  assert.deepEqual(writes, [['PUT', '/api/v1/provisioning/alert-rules/eiok-spend-rate', 'eiok-spend-rate'], ['POST', '/api/v1/provisioning/alert-rules', 'eiok-spend-rate']]);
  assert.ok(calls.every(([, path]) => !/dashboards|contact-points|folders/.test(path)), 'nothing but that rule (and reads)');
  assert.equal(calls.find(([m]) => m === 'PUT')[2], 'eiok-spend-rate');
  assert.deepEqual([r.uid, r.state, r.health], ['eiok-spend-rate', 'inactive', 'ok']);
  assert.equal(writes.find(([m]) => m === 'POST') && calls.filter(([m, p]) => m === 'POST' && p.includes('alert-rules')).length, 1);
  await assert.rejects(pushRule('no-such-rule', { dryRun: true, call }), /no alert rule/);
});

// Everything-is-OK#967 (the verifier's R2-M1): a full push before the deploy that carries 76c083d would fire "Alert
// inputs missing" and blind four rules, so `push` refuses until told the deploy is live; push-rule is not affected.
test('push refuses until the deploy is live (--after-deploy), names why and what to do; push-rule is not guarded', () => {
  const r = grafana.fullPushRefusal([]);
  assert.match(r, /^push refused: these rules need the production deploy that carries 76c083d \(Everything-is-OK#967\)/);
  assert.match(r, /push-rule/);
  assert.match(r, /push --after-deploy/);
  assert.equal(grafana.fullPushRefusal(['--after-deploy']), null);
  assert.equal(grafana.fullPushRefusal([], null), null, 'after the deploy, FULL_PUSH_WAITS_FOR = null lifts it');
  assert.deepEqual(grafana.FULL_PUSH_WAITS_FOR, { commit: '76c083d', issue: 'Everything-is-OK#967' });
  // The command itself stops before any request (no Grafana settings needed to see it).
  // The child runs in an empty folder (grafana.mjs reads .env from its working folder, so a checkout's real .env is out
  // of reach) with GRAFANA_URL pointing at a closed local port: a regressed guard can never push anything from here
  // (the round 3 verifier's R3-L4).
  const empty = mkdtempSync(join(tmpdir(), 'grafana-guard-'));
  const script = fileURLToPath(new URL('../tools/grafana.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, 'push'], { cwd: empty, encoding: 'utf8', timeout: 20_000,
    // NODE_OPTIONS carries test/netguard.mjs into the child (it starts with no other environment).
    env: { PATH: process.env.PATH, GRAFANA_URL: 'http://127.0.0.1:9', GRAFANA_SA_TOKEN: 'not-a-token', ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) } });
  try { rmSync(empty, { recursive: true, force: true }); } catch {}
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /^push refused: /);
  assert.match(readFileSync(new URL('../claude/monitoring.md', import.meta.url), 'utf8'), /Until the production deploy that\s+carries 76c083d is live \(Everything-is-OK#967\), `push` refuses/);
});

// Everything-is-OK#1124: the tile said nothing when the relay was off and showed another day's numbers. A "relay" field
// reads on or off from eiok_home_enabled, and its mapping is on that field alone, so "0 videos" stays a number.
test('Home relay today: a relay on/off field, mapped on that field only, and the description says when numbers show', () => {
  const p = dashboard().panels.find((x) => x.title === 'Home relay today');
  const relay = p.targets.find((t) => t.legendFormat === 'relay');
  assert.ok(relay, 'a relay field');
  assert.equal(relay.expr, 'max(eiok_home_enabled{env!="staging"})');
  assert.deepEqual(p.fieldConfig.defaults.mappings, [], 'no panel-wide mapping');
  const o = p.fieldConfig.overrides.find((x) => x.matcher.id === 'byName' && x.matcher.options === 'relay');
  const m = o.properties.find((x) => x.id === 'mappings').value;
  assert.deepEqual(m, [{ type: 'value', options: { 0: { text: 'off' }, 1: { text: 'on' } } }]);
  assert.match(p.description, /No new numbers are written while the relay is off/);
  assert.match(p.description, /stay until midnight Chicago, beside "relay off"/);
  // The reviewed copy is rebuilt.
  const built = JSON.parse(readFileSync(fileURLToPath(new URL('../grafana/dashboard.json', import.meta.url)), 'utf8'));
  const copy = (built.dashboard ?? built).panels.find((x) => x.title === 'Home relay today');
  assert.ok(copy.targets.some((t) => t.legendFormat === 'relay'), 'grafana/dashboard.json rebuilt');
});
