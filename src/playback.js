// Where a played ticket sends VRChat, and how long it waits to say so.
//   live streams          → youtube.com (VRChat already gets 1080p for live)
//   ordinary videos       → a Tunelio tunnel link: progressive mp4 (full seeking) first; the HLS playlist over the
//                           same media when Tunelio refuses the mp4 as too large (413) or the video is longer than
//                           progressiveMaxSeconds
//   anything going wrong  → youtube.com (VRChat's own resolver: 360p, but it plays)
//
// Tunelio builds the file on the first request for a link (10–35 s for a 15-minute to 10-hour video, measured
// 2026-10-19). Everything that asks for the link waits on that one build, so the ticket route needs to know, without
// waiting, whether a video is still building, how far along it probably is, and whether a player may be handed the
// link yet. A build is one `job` per video and quality (the room's pick, 720p by default since 2026-10-22): created by
// the first warm or play request, shared by everyone in the room and by late joiners, kept until shortly before the link
// expires.
//
// Why the waiting matters: VRChat resolves every URL with its own yt-dlp first, which gives up after 20 s of silence
// (measured) and only then hands the raw URL to AVPro, which waits on the same build again. So a ticket answer that
// takes longer than ~18 s costs the visitor the whole wait twice. `location()` therefore holds for at most `holdMs`.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { RESTRICTED } from './refusal.js';

const watch = (id) => `https://www.youtube.com/watch?v=${id}`;

// Build time follows the file size, not the length: Tunelio pulls the media at roughly 60 MB/s (2026-10-19:
// 220 MB in 4 s, 915 MB in 16 s, 3.5 GB in 58 s; a 2 GB progressive build failed with 503 after 115 s). /create
// answers with the size before the build starts, so the ETA and the quality/format choice can use it. These priors
// are per format: seconds per MB, plus a fixed part. Learned from every finished build (EWMA).
const RATE_PRIOR = { progressive: 0.017, hls: 0.03 };
const FIXED_PRIOR = { progressive: 2, hls: 3 };
// A build this quick was already at Tunelio (another visitor's, or ours a little earlier) and says nothing about how
// fast Tunelio builds: 2026-10-23, 3FJctU--OxI's builds again at 0.5–2 s (456–751 MB, "46–1600 MB/s") made the median of
// the last five ~260 MB/s, so the next fresh video (rI9x6DvOaao, 613 MB) was predicted 12 s and took 84 s. The quickest
// fresh builds seen took 3.4 s (30 MB at 360p); the fastest real speed seen was ~82 MB/s.
export const cachedBuild = (mb, buildMs) => buildMs < 3000 || mb / (buildMs / 1000) > 120;

// Smallest file whose first-byte 413 counts as refused for size. The smallest refused in the 2026-10-31 bracket was 5.2 GB;
// on 2026-11-06 Tunelio refused a 4389 MB 720p HLS build (sF80I-TQiW0, 11.9 h; Everything-is-OK#577), so 4000.
export const SIZE_REFUSAL_MIN_MB = 4000;

export class Playback {
  constructor({ tunelio, quality = '1080p', lowerQuality = '720p', maxMbForQuality = 1500, progressiveMaxMb = 6000,
    progressiveMaxSeconds = 12 * 3600, progressiveRetries = 2, marginSeconds = 20 * 60,
    pauseMinutes = 10, restrictedHours = 24, alert = () => {}, log = () => {}, now = () => Date.now(), probe = null, onBuild = () => {}, stateFile = null, liveFile = null, spend = null, onPaid = () => {}, outage = null }) {
    this.tunelio = tunelio;
    // Called with { id, quality } for every paid /create as it is made (src/server.js: the build_route event).
    this.onPaid = onPaid;
    // Tunelio's down state (src/outage.js, Everything-is-OK#1165): told how every /create here went, and every file. null: none.
    this.outage = outage;
    this.refusedLogged = new Map(); // "id@quality:format:reason" → when spend_refused was last logged
    this.quality = quality;
    // A file above maxMbForQuality MB at `quality` is made again at lowerQuality (10 more credits, roughly half the
    // build); above progressiveMaxMb MB (or progressiveMaxSeconds long) it is served as HLS. Progressive is the better
    // path for long files since Tunelio's fix of 2026-10-25 (it streams before the build ends; HLS answers only after
    // the whole build and loses it at ~125 s), so HLS is left for the very largest and for 413-refused files.
    this.lowerQuality = lowerQuality;
    this.maxMbForQuality = maxMbForQuality;
    this.progressiveMaxMb = progressiveMaxMb;
    this.progressiveMaxSeconds = progressiveMaxSeconds;
    // A progressive 503 (~115 s) is Tunelio's wait for the first bytes running out while the build carries on; asking
    // the same link again joins that build for free (Tunelio, 2026-10-25, answer 6), where a new /create would cost
    // 10 credits. HLS is not retried: a cut-off HLS build is discarded, so a retry starts it over.
    this.progressiveRetries = progressiveRetries;
    this.marginMs = marginSeconds * 1000;
    this.pauseMs = pauseMinutes * 60_000;
    // Videos Tunelio refused as age-restricted (world #305): videoId → until. youtube.com can't play them in VRChat either
    // (it asks to sign in), so they get `restricted` at once instead of a /create per play and a youtube.com fallback,
    // which VRChat retried every 2–6 s (prod 2026-10-28 21:56Z, ~25 plays in 70 s). Kept in memory only.
    this.restrictedMs = restrictedHours * 3600_000;
    this.restrictedIds = new Map();
    // Videos Tunelio refused as too long (world #420): videoId → until, no /create for them meanwhile. A Quest can't open
    // the youtube.com link, so the ticket route answers it too_long unless home takes the video. A PC keeps the link: under
    // VIDEO_MAX_HOURS those opened in Media Foundation, 8 h to 13.2 h (2026-10-31; not watched in a client). Only far longer
    // ones were seen failing (a 48 h video's and some 100 h ones' itag 18 links answered 500), and the cap stops those first.
    this.tooLongIds = new Map();
    this.forcedRestricted = new Map(); // the test plans among them (forceRestricted): videoId → { until, real: Tunelio's verdict it covers or null, set: the restrictedIds value it wrote }
    this.alert = alert;
    this.log = log;
    // Spend limits (src/spend.js, Everything-is-OK#478): asked before every new paid /create. null: none.
    this.spend = spend;
    this.now = now;
    // (url) → Promise<{ ok, refused }>: asks Tunelio for the first byte, which makes it build the file. `refused`
    // is Tunelio's 413 for a progressive file it won't assemble. Default: none (the link is trusted unbuilt).
    this.probe = probe;
    // ({ id, format, seconds, buildMs, ok }) after every finished build (metrics).
    this.onBuild = onBuild;
    this.jobs = new Map();     // "videoId@quality[@hls]" → job
    this.creates = new Map();  // "videoId@quality" → { promise, made }: the paid /create, shared
    this.speeds = [];          // recent build speeds { at, mbps }, newest last
    this.pausedUntil = 0;      // after out-of-credits / auth errors, skip Tunelio for a while
    // Learned build speed per format: seconds of build per second of video, and the fixed part. EWMA over builds.
    this.rate = { ...RATE_PRIOR };
    this.fixed = { ...FIXED_PRIOR };
    // What was learned survives a restart (every deploy is one): before 2026-10-23 a restart dropped the recent speeds
    // and went back to the priors (~33 MB/s at HLS, when that day's real builds ran at 3–7 MB/s), so the first plays
    // after a deploy were planned as if Tunelio were fast. Speeds and learned rates only: no video IDs.
    this.stateFile = stateFile;
    this.#load();
    // The paid /create links and the builds, so a restart (every deploy) neither pays again nor strands players: an
    // adaptive session's upper builds were held only here, and the 19:22 deploy on 2026-10-23 left a play on 360p for
    // the rest of the video. Builds that were in flight start again on the same link (no new /create). Stays on the
    // server, next to tickets.db, which holds video IDs too.
    this.liveFile = liveFile;
    this.#loadLive();
  }

  #loadLive() {
    if (!this.liveFile) return;
    let st;
    try { st = JSON.parse(readFileSync(this.liveFile, 'utf8')); } catch { return; }
    const now = this.now();
    for (const [key, made] of Object.entries(st.creates ?? {})) {
      if (made?.url && made.expires * 1000 - this.marginMs > now) this.creates.set(key, { made, promise: Promise.resolve(made) });
    }
    for (const j of Array.isArray(st.jobs) ? st.jobs : []) {
      if (!j?.id || !j.requested) continue;
      const data = { id: j.id, seconds: j.seconds };
      if (j.state === 'ready' && j.url && j.expiresMs - this.marginMs > now) {
        this.jobs.set(this.#key(data, j.requested, j.fixed), { ...j, waiters: [], promise: Promise.resolve() });
      } else if (j.state === 'building' && this.creates.has(`${j.id}@${j.requested}`)) {
        this.start(data, j.requested, { hls: j.fixed, maxMb: j.maxMb });
      }
    }
  }

  #saveLive() {
    if (!this.liveFile) return;
    const now = this.now();
    const creates = {};
    for (const [key, e] of this.creates) if (e.made?.url && e.made.expires * 1000 > now) creates[key] = e.made;
    const jobs = [];
    for (const j of this.jobs.values()) {
      if (j.state === 'failed' || (j.state === 'ready' && j.expiresMs <= now)) continue;
      const { waiters, promise, codecRead, ...rest } = j;
      jobs.push(rest);
    }
    try {
      writeFileSync(`${this.liveFile}.tmp`, JSON.stringify({ creates, jobs }));
      renameSync(`${this.liveFile}.tmp`, this.liveFile);
    } catch (err) { this.log({ event: 'live_state_failed', message: String(err?.message ?? err).slice(0, 200) }); }
  }

  #load() {
    if (!this.stateFile) return;
    let st;
    try { st = JSON.parse(readFileSync(this.stateFile, 'utf8')); } catch { return; }
    const since = this.now() - 2 * 3600_000;
    this.speeds = (Array.isArray(st.speeds) ? st.speeds : [])
      .filter((x) => Number.isFinite(x?.at) && x.at >= since && x.mbps > 0 && x.mbps <= 120).slice(-50);
    for (const f of Object.keys(RATE_PRIOR)) {
      if (st.rate?.[f] > 0) this.rate[f] = st.rate[f];
      if (st.fixed?.[f] > 0) this.fixed[f] = st.fixed[f];
    }
  }

  #save() {
    if (!this.stateFile) return;
    try {
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify({ speeds: this.speeds, rate: this.rate, fixed: this.fixed }));
      renameSync(`${this.stateFile}.tmp`, this.stateFile);
    } catch (err) { this.log({ event: 'speed_state_failed', message: String(err?.message ?? err).slice(0, 200) }); }
  }

  // More measured speeds from elsewhere (server.js: the probe's stored builds), merged in time order.
  seedSpeeds(rows) {
    const have = new Set(this.speeds.map((x) => x.at));
    for (const r of rows) if (r.mbps > 0 && r.mbps <= 120 && !have.has(r.at)) this.speeds.push({ at: r.at, mbps: r.mbps });
    this.speeds.sort((a, b) => a.at - b.at);
    if (this.speeds.length > 50) this.speeds.splice(0, this.speeds.length - 50);
  }

  // True while `id` is known to be age-restricted (see restrictedIds).
  restricted(id) {
    const until = this.restrictedIds.get(id);
    if (until && this.now() >= until) this.restrictedIds.delete(id);
    return Boolean(until && this.now() < until);
  }

  // True while `id` is known to be too long for Tunelio (see tooLongIds).
  tooLong(id) {
    const until = this.tooLongIds.get(id);
    if (until && this.now() >= until) this.tooLongIds.delete(id);
    return Boolean(until && this.now() < until);
  }

  // A test plan (/ops/plan mode restricted): `id` answers as if Tunelio had refused it as age-restricted, for `minutes`,
  // so the world's restricted message can be tested without an age-gated video (#305). 0 clears it. Memory only.
  // Only the plan's own verdict is cleared (Everything-is-OK#783, review 2026-11-15): every /ops/plan calls this with 0,
  // and it used to delete Tunelio's real age-restricted verdict too, so that video's next play made another /create,
  // refused again (refunded in the spend gate; Tunelio charges nothing for a failed call, as src/server.js counts it).
  // A plan over a real verdict keeps the later of the two and gives the real one back when cleared, unless a real
  // refusal has set a new one meanwhile.
  forceRestricted(id, minutes) {
    const plan = this.forcedRestricted.get(id);
    if (plan) {
      this.forcedRestricted.delete(id);
      if (this.restrictedIds.get(id) === plan.set) {
        if (plan.real) this.restrictedIds.set(id, plan.real); else this.restrictedIds.delete(id);
      }
    }
    if (!minutes) return;
    const until = this.now() + minutes * 60_000;
    const real = this.restrictedIds.get(id) ?? null;
    const set = Math.max(until, real ?? 0);
    this.forcedRestricted.set(id, { until, real, set });
    this.restrictedIds.set(id, set);
  }

  forcedRestrictions() {
    for (const [id, { until }] of this.forcedRestricted) if (until <= this.now()) this.forcedRestricted.delete(id);
    return [...this.forcedRestricted].map(([id, { until }]) => ({ id, mode: 'restricted', until: new Date(until).toISOString() }));
  }

  // Static answers that need no build: live streams, Tunelio off or paused.

  #direct(data) {
    const id = data.id;
    if (this.restricted(id)) return { location: null, via: 'restricted', reason: 'restricted' };
    if (data.live) return { location: watch(id), via: 'youtube', reason: 'live' };
    if (this.tooLong(id)) return { location: watch(id), via: 'youtube', reason: 'too_long' };
    if (!this.tunelio?.enabled) return { location: watch(id), via: 'youtube', reason: 'disabled' };
    if (this.now() < this.pausedUntil) return { location: watch(id), via: 'youtube', reason: 'paused' };
    return null;
  }

  // Jobs are kept per video, quality and kind: `hls` jobs are the adaptive playlist's variants (src/adaptive.js), always
  // HLS and never re-made at another quality; `maxMb` gives up on a file larger than that (a 1080p upgrade that would
  // not finish before Tunelio's ~2-minute limit).
  #key(data, quality, hls) { return `${data.id}@${quality}${hls ? '@hls' : ''}`; }

  // The job for a video at a quality, if there is one (no build is started).
  peek(data, quality = this.quality, { hls = false } = {}) { return this.jobs.get(this.#key(data, quality, hls)) ?? null; }

  // The job for a video at a quality, started if there is none (or the old one expired or failed long enough ago to
  // retry). ticket data: { id, live?, seconds? }
  #stale(job, now) {
    return job.state === 'ready' ? job.expiresMs - this.marginMs <= now
      : job.state === 'failed' ? now - job.endedMs > (job.reason === 'too_long' ? this.restrictedMs : 30_000) : false;
  }

  // Whether start() would begin a new build (a paid /create) rather than return a job it holds or refuse; the
  // lookup warm's cap counts only those (Everything-is-OK#449).
  wouldBuild(data, quality = this.quality, { hls = false } = {}) {
    if (data.live || this.restricted(data.id) || this.tooLong(data.id)) return false;
    const job = this.jobs.get(this.#key(data, quality, hls));
    return !job || this.#stale(job, this.now());
  }

  // spend_refused once per video, quality and reason while it keeps being refused (a stretch: none in the last minute),
  // so a rung retried at every master load (src/adaptive.js) or a player's retries log it once.
  #refusedLog(line) {
    const now = this.now();
    const key = `${line.id}@${line.quality}:${line.hls ? 'hls' : 'p'}:${line.reason}`;
    const last = this.refusedLogged.get(key);
    this.refusedLogged.delete(key);
    this.refusedLogged.set(key, now);
    if (this.refusedLogged.size > 2000) this.refusedLogged.delete(this.refusedLogged.keys().next().value);
    if (!(now - last < 60_000)) this.log(line);
  }

  // Tunelio builds running now (src/server.js homeWhy: tunelio_busy).
  building() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.state === 'building') n++;
    return n;
  }

  // Why a new build of this video may not start now (src/spend.js): 'budget', 'cap' or null. Null too when start()
  // would not build (a job is there, or the video is refused anyway), so cached plays never meet the limits.
  spendRefusal(data, quality = this.quality, { hls = false, peek = false } = {}) {
    if (!this.spend || !this.tunelio?.enabled || !this.wouldBuild(data, quality, { hls })) return null;
    if (this.creates.get(`${data.id}@${quality}`)?.made) return null; // the /create is paid for already
    return this.spend.refuse(data.id, { peek });
  }

  start(data, quality = this.quality, { hls = false, maxMb = 0 } = {}) {
    if (data.live) return null; // Tunelio refuses live streams (400 "Live streams are not supported"); they play from youtube.com
    const id = data.id;
    if (this.restricted(id) || this.tooLong(id)) return null; // refused: no more /create calls for it (world #305, #420)
    const key = this.#key(data, quality, hls);
    const now = this.now();
    let job = this.jobs.get(key);
    if (job) {
      if (!this.#stale(job, now)) return job;
      this.jobs.delete(key);
    }
    const refused = this.spendRefusal(data, quality, { hls });
    if (refused) { this.#refusedLog({ event: 'spend_refused', id, reason: refused, quality, hls }); return null; }
    if (this.jobs.size > 2000) for (const [k, j] of this.jobs) if (j.state !== 'building') this.jobs.delete(k);
    const seconds = Math.max(0, data.seconds ?? 0);
    const format = hls || seconds > this.progressiveMaxSeconds ? 'hls' : 'progressive';
    job = { id, seconds, format, fixed: hls, maxMb, mb: 0, requested: quality, quality, state: 'building', startedMs: now, endedMs: 0, url: null, expiresMs: 0, reason: null, waiters: [] };
    job.promise = this.#build(job).finally(() => { for (const w of job.waiters) w(); job.waiters = []; });
    this.jobs.set(key, job);
    this.#saveLive();
    return job;
  }

  // One paid /create per video and quality while its link lasts, shared by the progressive and HLS builds of it (the
  // same link serves both: &progressive=1 or &hls=1) and by planning (src/adaptive.js reads the size first).
  // The size of a quality whose /create has already answered, in MB, else null (no call).
  knownMb(id, quality) {
    const fileSize = this.creates.get(`${id}@${quality}`)?.made?.fileSize;
    return fileSize > 0 ? Math.round(fileSize / 1e5) / 10 : null;
  }

  made(id, quality) {
    // Planning asks for the size again when its plan runs out (src/adaptive.js): no /create for a refused video.
    if (this.tooLong(id)) return Promise.reject(Object.assign(new Error('Video is too long.'), { status: 413 }));
    const key = `${id}@${quality}`;
    const hit = this.creates.get(key);
    if (hit && (!hit.made || hit.made.expires * 1000 - this.marginMs > this.now())) return hit.promise;
    // Every paid /create comes through here, adaptive planning's size reads included: the spend limits apply to all.
    let refund = null;
    if (this.spend) {
      const refused = this.spend.refuse(id);
      if (refused) return Promise.reject(Object.assign(new Error(`spend ${refused}`), { status: 429, code: refused, spend: true }));
      refund = this.spend.charge();
    }
    try { this.onPaid({ id, quality }); } catch { /* an event, never in the way of the build */ }
    // A refund on failure: Tunelio charges nothing for a failed call. A timeout on our side refunds too, though Tunelio
    // may have charged it (noted in src/spend.js).
    const entry = { made: null };
    entry.promise = this.tunelio.create(id, quality).then((m) => { entry.made = m; this.outage?.answered(); this.#saveLive(); return m; },
      (err) => { this.creates.delete(key); refund?.(); this.outage?.failed(id, err); throw err; }); // failed calls cost nothing
    this.creates.set(key, entry);
    if (this.creates.size > 4000) for (const [k, e] of this.creates) if (e.made && e.made.expires * 1000 < this.now()) this.creates.delete(k);
    return entry.promise;
  }

  // The file size Tunelio reports for a video at a quality, in MB (costs the /create, which the build then reuses).
  async size(data, quality) {
    const m = await this.made(data.id, quality);
    return Math.round((m.fileSize ?? 0) / 1e5) / 10;
  }

  // Seconds a build of this many MB is expected to take. Tunelio's speed swings with the hour (2026-10-22: 35–82 MB/s at
  // 00:45 UTC, 4–6 MB/s for every build from 01:28 to 01:42), so the median speed of the last few builds within two hours
  // (visitors' and the probe's) beats the long-run average; with fewer than two, the learned average.
  predict(format, mb) {
    const recent = this.#recent();
    if (recent.length >= 2) return this.fixed[format] + Math.max(0, mb) / recent[Math.floor(recent.length / 2)];
    return this.fixed[format] + this.rate[format] * Math.max(0, mb);
  }

  // Whether predict() rests on measured builds (two or more in the last two hours) rather than the learned average,
  // which after a restart is the prior, ~33 MB/s at HLS (2026-10-23: real builds that day were 3–7 MB/s).
  measured() { return this.#recent().length >= 2; }

  #recent() {
    const since = this.now() - 2 * 3600_000;
    return this.speeds.filter((x) => x.at >= since).slice(-5).map((x) => x.mbps).sort((a, b) => a - b);
  }

  // A measured build speed (MB/s): small files are mostly fixed overhead, so only 20 MB and up count.
  speed(mb, buildMs, at = this.now()) {
    if (!(mb >= 20) || !(buildMs > 0)) return;
    this.speeds.push({ at, mbps: mb / (buildMs / 1000) });
    if (this.speeds.length > 50) this.speeds.shift();
  }

  // Learn from a finished build (visitors' and the speed probe's): split the time into a fixed part and a per-MB
  // part, nudging both toward this build.
  learn(format, mb, buildMs) {
    if (!(mb > 0) || !(buildMs > 500) || !this.rate[format] || cachedBuild(mb, buildMs)) return;
    this.speed(mb, buildMs);
    const fixed = this.fixed[format], rate = this.rate[format];
    const k = Math.min(3, Math.max(0.3, buildMs / 1000 / Math.max(1, fixed + rate * mb))); // > 1: slower than predicted
    this.rate[format] = Math.max(0.0005, rate * (0.7 + 0.3 * k));
    this.fixed[format] = Math.max(1, fixed * (0.7 + 0.3 * k));
    this.#save();
  }

  async #create(job, quality) {
    const made = await this.made(job.id, quality);
    job.quality = made.quality || quality;
    job.mb = Math.round((made.fileSize ?? 0) / 1e5) / 10;
    return made;
  }

  async #build(job) {
    const id = job.id;
    let made;
    try {
      made = await this.#create(job, job.requested);
      if (job.fixed && job.maxMb && job.mb > job.maxMb) return this.#finish(job, { ok: false, reason: 'too_big' });
      if (!job.fixed && job.mb > this.maxMbForQuality && this.lowerQuality && this.lowerQuality !== job.requested) {
        this.log({ event: 'build_downgrade', id, mb: job.mb, from: job.quality, to: this.lowerQuality });
        made = await this.#create(job, this.lowerQuality);
      }
      if (!job.fixed && job.format === 'progressive' && job.mb > this.progressiveMaxMb) job.format = 'hls';
    } catch (err) {
      if (err.spend) return this.#finish(job, { ok: false, reason: err.code }); // over a spend limit: no call was made
      this.log({ event: 'tunelio_error', id, status: err.status, code: err.code, message: String(err.message).slice(0, 200) });
      if (err.status === 402 || err.status === 401) {
        this.pausedUntil = this.now() + this.pauseMs;
        this.alert(err.status === 402 ? 'credits_out' : 'auth',
          err.status === 402
            ? 'Tunelio is out of credits: search videos now play through YouTube at 360p.'
            : 'Tunelio refused the API key: search videos now play through YouTube at 360p.');
      }
      if (RESTRICTED.test(`${err.code ?? ''} ${err.message ?? ''}`)) {
        this.restrictedIds.set(id, this.now() + this.restrictedMs);
        while (this.restrictedIds.size > 5000) this.restrictedIds.delete(this.restrictedIds.keys().next().value);
        return this.#finish(job, { ok: false, reason: 'restricted' });
      }
      // 413 as well as the words: a 504 "Upstream took too long to respond." is a passing failure, not this.
      if (err.status === 413 && /too long/i.test(`${err.code ?? ''} ${err.message ?? ''}`)) {
        this.tooLongIds.set(id, this.now() + this.restrictedMs);
        while (this.tooLongIds.size > 5000) this.tooLongIds.delete(this.tooLongIds.keys().next().value);
        return this.#finish(job, { ok: false, reason: 'too_long' });
      }
      return this.#finish(job, { ok: false, reason: 'tunelio_failed' });
    }
    // /create answered: the all-clear for whichever of these alerted (sent only if it did). tunelio_down's is src/outage.js's.
    this.alert.resolve?.('credits_out', 'Tunelio has credits again: HD playback and captions are back.');
    this.alert.resolve?.('auth', 'Tunelio accepts the API key again: videos play in HD.');
    const expiresMs = made.expires * 1000 || this.now() + 3600_000;
    const link = (format) => made.url + (format === 'hls' ? '&hls=1' : '&progressive=1');
    if (this.probe) {
      // The first request makes Tunelio build the file; a refused progressive build (413) falls back to HLS.
      // status: Tunelio's answer when it fails (0 = no answer: timeout or network, `error` says which), logged with the
      // failure. 2026-10-23: 1080p HLS builds failed after 115–128 s, and one after 63 s, without a record of why.
      const tryProbe = async (url) => {
        try { return await this.probe(url); } catch (err) { return { ok: false, refused: false, status: 0, error: err?.name ?? 'error' }; }
      };
      let r = await tryProbe(link(job.format));
      for (let n = 1; !r.ok && r.status === 503 && job.format === 'progressive' && n <= this.progressiveRetries; n++) {
        this.log({ event: 'build_retry', id, quality: job.quality, mb: job.mb, attempt: n, status: r.status, ms: this.now() - job.startedMs });
        r = await tryProbe(link('progressive'));
      }
      if (!r.ok && r.refused && job.format === 'progressive') {
        job.format = 'hls';
        r = await tryProbe(link('hls'));
      }
      // Refused for size at the lowest quality we build: no build can play it (world #420, 2026-10-31: 720p files from
      // ~5.2 GB HLS and ~5.5 GB progressive answered 413 at every length tried, 6 h to 14 h). Kept on this job only, not
      // the video: an HLS refusal can come with a progressive file that builds (a 5.2 GB 6 h video did), and a higher
      // quality's refusal says nothing about the lower one. Only a file that large: a stray 413 on a small one is retried
      // in 30 s like any failed build, not remembered for a day.
      if (!r.ok && r.refused && job.quality === this.lowerQuality && job.mb >= SIZE_REFUSAL_MIN_MB) return this.#finish(job, { ok: false, reason: 'too_long', status: r.status });
      if (!r.ok) return this.#finish(job, { ok: false, reason: 'build_failed', url: link(job.format), expiresMs, status: r.status, error: r.error });
    }
    return this.#finish(job, { ok: true, url: link(job.format), expiresMs });
  }

  #finish(job, { ok, reason = null, url = null, expiresMs = 0, status, error }) {
    job.endedMs = this.now();
    job.state = ok ? 'ready' : 'failed';
    job.url = url;
    job.expiresMs = expiresMs;
    job.reason = reason;
    const buildMs = job.endedMs - job.startedMs;
    if (ok) { this.learn(job.format, job.mb, buildMs); this.outage?.worked(job.id); }
    this.#saveLive();
    this.log({ event: ok ? 'tunelio_link' : 'build_failed', id: job.id, quality: job.quality, hls: job.format === 'hls', mb: job.mb, buildMs, seconds: job.seconds, reason,
      ...(ok && cachedBuild(job.mb, buildMs) ? { cached: true } : {}), ...(status !== undefined ? { status } : {}), ...(error ? { error } : {}) });
    try { this.onBuild({ id: job.id, format: job.format, quality: job.quality, seconds: job.seconds, mb: job.mb, buildMs, ok, reason }); } catch { /* metrics only */ }
    return job;
  }

  etaSeconds(job) {
    // Before /create answers the size is unknown: guess 150 MB for every 10 minutes (a typical 1080p music video).
    const mb = job.mb > 0 ? job.mb : Math.max(60, job.seconds / 600 * 150);
    const total = this.fixed[job.format] + this.rate[job.format] * mb;
    return Math.max(2, Math.round(total - (this.now() - job.startedMs) / 1000));
  }

  // What the tablet shows while a video is prepared. Never waits. `warm` starts the build when there is none.
  //   { state: 'live'|'youtube'|'building'|'ready'|'failed', format?, elapsed?, eta?, progress? }
  status(data, { warm = true, quality = this.quality, hls = false } = {}) {
    const direct = this.#direct(data);
    if (direct?.via === 'restricted') return { state: 'failed', reason: 'restricted', error: 'restricted' };
    if (direct) return { state: direct.reason === 'live' ? 'live' : 'youtube', reason: direct.reason };
    const refused = warm ? this.spendRefusal(data, quality, { hls }) : null;
    if (refused) return { state: 'youtube', reason: refused };
    const job = warm ? this.start(data, quality, { hls }) : this.peek(data, quality, { hls });
    if (!job) return { state: 'idle' };
    if (job.state === 'ready') return { state: 'ready', format: job.format, quality: job.quality, mb: job.mb, elapsed: Math.round((job.endedMs - job.startedMs) / 1000) };
    if (job.state === 'failed' && job.reason === 'too_long') return { state: 'youtube', reason: 'too_long' }; // as #direct says it; the ticket route answers a Quest
    if (job.state === 'failed') return { state: 'failed', format: job.format, reason: job.reason, ...(job.reason === 'restricted' ? { error: 'restricted' } : {}) };
    const elapsed = (this.now() - job.startedMs) / 1000;
    const eta = this.etaSeconds(job);
    return { state: 'building', format: job.format, quality: job.quality, mb: job.mb, elapsed: Math.round(elapsed), eta,
      progress: Math.round(Math.min(0.95, elapsed / Math.max(1, elapsed + eta)) * 100) / 100 };
  }

  // Resolves when the job has finished building or after holdMs, whichever is first.
  wait(job, holdMs = Infinity) {
    if (job.state !== 'building') return Promise.resolve(job);
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { if (timer) clearTimeout(timer); resolve(job); };
      job.waiters.push(done);
      if (Number.isFinite(holdMs)) timer = setTimeout(done, Math.max(0, holdMs));
    });
  }

  // Where to send a player. Waits for the build at most `holdMs` (default: for ever, as before).
  //   { location, via: 'tunelio'|'youtube', reason?, ready }  — ready=false means the hold ran out while building.
  async location(data, { holdMs = Infinity, quality = this.quality, hls = false } = {}) {
    const direct = this.#direct(data);
    if (direct) return { ...direct, ready: true };
    const refused = this.spendRefusal(data, quality, { hls });
    if (refused) return { location: watch(data.id), via: 'youtube', reason: refused, ready: true };
    const job = this.start(data, quality, { hls });
    if (!job) return { location: watch(data.id), via: 'youtube', reason: 'refused', ready: true };
    await this.wait(job, holdMs);
    if (job.state === 'building') return { location: job.url, via: 'tunelio', reason: 'building', ready: false };
    if (job.state === 'ready') return { location: job.url, via: 'tunelio', quality: job.quality, ready: true };
    if (job.reason === 'restricted') return { location: null, via: 'restricted', reason: 'restricted', ready: true };
    return { location: watch(data.id), via: 'youtube', reason: job.reason ?? 'tunelio_failed', ready: true };
  }
}

// Asks for the first byte of a link. Tunelio builds the file on that first request (so this is the build),
// and answers 413 when a progressive file is too large to assemble. Timeout: builds can take over a minute for
// very long videos.
export function linkProbe({ fetcher = fetch, timeoutMs = 150_000 } = {}) {
  return async (url) => {
    const res = await fetcher(url, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(timeoutMs) });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return { ok: res.status === 200 || res.status === 206, refused: res.status === 413, status: res.status };
  };
}

// Which kind of client is asking for a ticket, by User-Agent:
//   string — VRChat's string/image downloader (UnityWebRequest): the tablet warming or watching a build
//   ytdlp  — VRChat's resolver (a Chrome-like UA)
//   avpro  — the AVPro / Media Foundation player itself (anything else that isn't a browser-like UA)
// An Android video player: Quest's AVPro (ExoPlayer) or VizVid's fallback, Android's MediaPlayer ("stagefright"). Both
// pick the format from the URL they were handed, before following redirects (Quest 2, 2026-10-22): a ticket has no
// extension, so it opens as a progressive file and an HLS playlist behind it fails with "Loading failed".
export function isAndroidPlayer(ua = '') {
  const s = String(ua);
  return /Android/i.test(s) && !/Mozilla\//i.test(s) && !/UnityPlayer|UnityWebRequest/i.test(s);
}

// The platform a ticket request comes from, for play_platform (Everything-is-OK#586): a .m3u8 ticket (only the world's
// Android build bakes those) or an Android player (AVPro's ExoPlayer, Unity's stagefright) is android; the PC's player
// (NSPlayer/WMF) and VRChat's resolver from Windows are pc. Until #586 the resolver's requests counted no platform, so
// a PC play whose resolver got the redirect (its player then opens the link, not the ticket) was never counted pc: 27
// such play events in 24 h on prod (2026-11-06). Anything else (a Mozilla UA from neither, an unknown client) is none.
// An empty User-Agent counts pc because clientKind treats it as the PC player (as before #586; none among the 24 h of
// prod plays on 2026-11-06), so a scanner without one would count pc: kept, as the rest of the ticket answer agrees.
export function playPlatform(ua = '', hlsTicket = false) {
  const s = String(ua);
  if (hlsTicket || isAndroidPlayer(s)) return 'android';
  const kind = clientKind(s);
  if (kind === 'avpro') return 'pc';
  if (kind === 'ytdlp') return /Android/i.test(s) ? 'android' : /Windows NT/i.test(s) ? 'pc' : null;
  return null;
}

export function clientKind(ua = '') {
  const s = String(ua);
  if (/UnityPlayer|UnityWebRequest/i.test(s)) return 'string';
  if (/Mozilla\/.*(Chrome|Firefox|Safari)/i.test(s)) return 'ytdlp';
  if (!s) return 'avpro';
  return /NSPlayer|Windows-Media-Player|MediaFoundation|AVPro|WMFSDK|Microsoft-/i.test(s) ? 'avpro' : 'other';
}
