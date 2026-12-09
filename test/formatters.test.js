// Everything-is-OK#981: a new Intl.DateTimeFormat with a time zone holds about 25 KB of native ICU memory that V8
// doesn't count, freed only at a full GC (measured on staging 2026-12-09: +25 MiB of malloc heap per 1,000, 0 for 1,000
// format() calls on one formatter). /healthz and /ops/state read DataApi.unitsToday, 240 times an hour on production,
// and built one each time: about 6 MiB/h of the search service's own memory. Hot paths must reuse their formatters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DataApi } from '../src/dataapi.js';
import { forecast } from '../src/stats.js';

// Counts Intl.DateTimeFormat constructions while fn runs (with or without `new`).
function constructions(fn) {
  const Real = Intl.DateTimeFormat;
  let n = 0;
  const Counting = new Proxy(Real, {
    construct(target, args, newTarget) { n++; return Reflect.construct(target, args, newTarget === Counting ? target : newTarget); },
    apply(target, self, args) { n++; return Reflect.apply(target, self, args); },
  });
  Intl.DateTimeFormat = Counting;
  try { fn(); } finally { Intl.DateTimeFormat = Real; }
  return n;
}

test('DataApi.unitsToday reuses one formatter: no Intl.DateTimeFormat per read (Everything-is-OK#981)', () => {
  let now = Date.UTC(2026, 11, 9, 7, 59, 0); // 23:59 Pacific on 12-08
  const api = new DataApi({ key: 'k', now: () => now });
  const n = constructions(() => { for (let i = 0; i < 200; i++) assert.equal(api.unitsToday, 0); });
  assert.ok(n <= 1, `${n} formatters built for 200 reads`);
  // The Pacific day still rolls over: units used today reset at Pacific midnight, not UTC's.
  api.used = 101;
  now += 30_000; // 23:59:30 Pacific, still 12-08
  assert.equal(api.unitsToday, 101);
  now += 60_000; // 00:00:30 Pacific on 12-09
  assert.equal(api.unitsToday, 0);
});

test('stats forecast reuses one formatter for the hour of day (Everything-is-OK#981)', () => {
  const args = { remaining: 50_000, spent: 3000, today: '2026-12-09', renewDay: 1, now: Date.UTC(2026, 11, 9, 18, 0, 0), tz: 'America/Chicago' };
  const first = forecast(args);
  const n = constructions(() => { for (let i = 0; i < 100; i++) assert.deepEqual(forecast(args), first); });
  assert.ok(n <= 1, `${n} formatters built for 100 forecasts`);
  // 18:00Z is 12:00 in Chicago: 8 days elapsed plus half of today.
  assert.equal(first.perDay, Math.round(3000 / (8 + 12 / 24)));
});
