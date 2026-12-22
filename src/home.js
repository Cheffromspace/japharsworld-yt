// Home relay playback (owner, 2026-10-23: "prefer Tunelio within the budget, home slightly for longer videos, daily
// cap"). A relay worker on the owner's home connection (relay/media.js) has yt-dlp resolve the video's stream URLs,
// which only work from the IP that resolved them, so the media itself has to come through here: ffmpeg at home cuts
// it into HLS segments without re-encoding and the worker PUTs each segment and the playlist to
// /relay/media/<token>/<file>. Players get /home/<token>/index.m3u8 and start once the first segments are here.
//
// Measured 2026-10-22/23 (claude/play-latency.md): home downloads 8–27 MB/s and uploads ~8–12 MB/s, so the upload
// outruns playback ~40×. Android players can't open HLS behind a plain ticket (f331bcc), so they come here only through a
// .m3u8 ticket (the world's Android build) and only with HOME_ANDROID=on (server.js).
//
// The playlist: a growing EVENT playlist played from 0:00 in VizVid, but as a live stream (no seek bar, 2026-10-23),
// for the whole play even after #EXT-X-ENDLIST arrived; a finished one has the seek bar. So the worker uploads the
// whole playlist, ENDLIST included, as soon as it knows the segment length (YouTube's keyframes are evenly spaced: a
// 6 h mix was 4388 × 5.071733 s + a 3.09 s tail), and a segment a player asks for before it is here is held until it
// arrives (segmentHoldMs). If ffmpeg's segments turn out different, the worker uploads the real playlist at the end.
//
// A session is one video at one quality: building until its first playlist with a segment arrives, then ready
// (playable while the rest uploads), ended once the playlist has ENDLIST and every segment it lists is here. Sessions
// are saved next to their files (meta.json), with when a player last fetched from them, and reloaded on start, so a
// deploy doesn't cut plays off, a paused one included (Everything-is-OK#1011); the daily use is
// saved too (day.json), so it doesn't reset the cap. Files stay keepHours, oldest finished first out above maxGb
// (8 GB: 1080p sessions are 0.6–1.6 GB and the Linode's / is 25 GB, 2026-10-25), never one building or being played;
// a build counts its expected size against maxGb from its start (#expectedMb), so room is made before it grows.
//
// Segments on demand (Everything-is-OK#367): the worker uploads in order, so a player that seeks far ahead of the upload
// (resuming a long video part way) asks for a segment minutes away. Prod, 2026-10-30 00:37Z: a 4.1 h 1080p play from
// the worker's cache went up in order at ~6.9 MB/s (8404 MB in 1220 s), the player's seg550 would have come ~250 s in,
// each request was held 20 s and the world reloaded every ~30 s, so it froze for good. Now a segment a player waits for
// that isn't next in line becomes the session's want, and every answer to the worker's uploads names it (x-media-want,
// server.js) until it is here; the worker sends it next (relay/media.js).
// Behind HOME_SEEK_WANT (seekWant, default off; Everything-is-OK#727, coordinator 2026-11-13): the owner saw a black
// screen after far seeks on staging (2026-11-12 00:46Z) with every segment the player asked for answered 200 within
// 3.8 s, so the cause wasn't found on the service side; off keeps the release on the old in-order upload (no want, no
// x-media-want, so no cache jump, no wanted-first upload and no seek run on the worker) until that is understood. That
// is the pre-phase-1 upload on a keyframe-cut worker (prod's). A worker with RELAY_SPLIT_BY_TIME=on still starts phase
// 2's fill runs when run 0 stops short, wants or not (relay/media.js fill; the #727 play went through one at seg415).
//
// The disk itself (freeFloorGb, HOME_FREE_FLOOR_GB): maxGb is a target, not a limit, since a session being played or
// built stays. Prod, 2026-10-30 00:58Z: an 8.4 GB played session and a 10.7 GB build over a 12 GB cap filled the
// Linode's 24.6 GB disk (Alloy's WAL broke, the build failed on ENOSPC). So a build starts only if the disk's free space,
// less what the unfinished builds and it will still grow, stays above the floor (finished sessions are evicted for it
// first, #room), and a build is stopped when free space falls under half the floor.
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, statfsSync, rmSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { dayOf } from './metrics.js';

const SEGMENT = /^seg\d{1,5}\.ts$/;
const segIndex = (file) => Number(file.slice(3, -3));
// A segment a player waits for more than this past the last one uploaded, or before it (a gap left by a jump), is
// wanted; the next ones in line are coming anyway.
const WANT_AHEAD = 2;
const TOKEN = /^[a-f0-9]{18}$/;
const MAX_SEGMENT_BYTES = 64 << 20;
const DAY_SAVE_MS = 30_000; // today's use goes to day.json at most this often while segments arrive (#saveDaySoon)
const RETRY_MS = 60_000; // a failed session is tried again after this long
// An unfinished session with no upload for this long has no worker stream behind it any more (it died or was stopped);
// a live one uploads every few seconds, and a server restart only pauses it for seconds (the worker retries).
const STALE_MS = 5 * 60_000;
// A copy this much shorter than the video is short (cut_short below): relay/cache.js's SHORT_S, the worker's rule, kept
// here rather than imported so the search service runs nothing from relay/ (deploy/update.sh restarts it for src/ only;
// test/cut-short.test.js checks the two match).
export const SHORT_S = 10;
// A session a player fetched from this recently is being played: the sweep leaves it alone. Players fetch a segment
// every few seconds, and a paused one picks up where it was.
const PLAYING_MS = 5 * 60_000;
// A player's fetches reach meta.json at most this often (file()), and all of them on shutdown (flush()): a restart then
// knows who was watching (Everything-is-OK#1011, 2026-11-23: #load gave every reloaded session "never fetched", so a
// start in the next 5 minutes could evict a copy under a paused player). After a crash (no flush) the last fetch read
// back can be up to this much old. One ~200-byte write per 30 s per session being played, whatever the player count.
const GET_SAVE_MS = 30_000;
// A 1080p home session's MB per second of video, the high end measured (0.46–0.57, 2026-10-26: a 4.1 h mix, 8404 MB):
// what a build counts against maxGb before its first segments say better (#expectedMb).
export const MB_PER_SECOND = 0.57;
// MB per second of video by home quality, for the per-visitor allowance (src/server.js startHome): 1080p as above;
// 720p files are 1.5-3x smaller than 1080p (claude/play-latency.md, 11 videos, 2026-10-22; a 22-minute 720p video was
// 216 MB, 0.16 MB/s), so 0.38, the high end. Unknown qualities count at 1080p's rate.
export const MB_PER_SECOND_AT = { '1080p': MB_PER_SECOND, '720p': 0.38 };
export const mbPerSecond = (quality) => MB_PER_SECOND_AT[quality] ?? MB_PER_SECOND;
const FREE_CHECK_MS = 5_000; // a build's uploads look at the disk's free space at most this often

// Unused builds (idleMs, HOME_IDLE_SECONDS; Everything-is-OK#1069, coordinator's call 2026-11-27). OFF by default (0)
// since 2026-11-28: the coordinator's call after the owner's "I really don't like someone having an out of sync video"
// (a Quest asking after a drop gets a fresh growing build, from 0, not in step with the room; the choice is the owner's,
// card Everything-is-OK#1074); staging sets 30 to keep collecting data. With idleMs 0, #unused is always false, so
// nothing below happens (no 410, no idle mark, no hour tag). With it set: with
// HOME_ANDROID_GROWING a PC player moved off a growing session to Tunelio (markUneven) leaves the session building for a
// Quest that may be on it, and nothing stopped it when there was none (a PC visitor's tablet status marks it too: below). Staging 2026-11-27 19:23Z: a 2 h 19 min 1080p
// build kept downloading and uploading the whole video, holding the home line's upload (~12 MB/s), with no player ever
// fetching from it. "Moved off" is wider than a play: a PC visitor's tablet status of a long video starts the home build
// and, once it is ready, marks it the same way (src/server.js tabletStatus → leaveHome with count:false → markUneven), so
// a PC visitor who only looked at the video on the tablet leaves a build that is dropped too (verifier-unused1, M3:
// two PC tablet polls and no play → 410, home_idle). So a session a PC was moved off, that no player has fetched anything from (not one playlist or
// segment: one fetch exempts it for good, so a paused player or a long buffer never looks idle), still uploading and
// not held for (settle), is dropped idleMs after the later of the move, its ready time and the last time it was handed
// to anyone (a home answer or pin sent to a player, a tablet status that returned it: used()). Decided at the worker's next upload, which gets 410:
// the worker kills ffmpeg (its YouTube download stops with it), keeps no half copy in its cache and frees its stream.
// 30 s (staging's setting, and the default until 2026-11-28; coordinator, 2026-11-27): a Quest handed the playlist fetched it 24 ms later
// (staging 2026-11-27 18:25:26Z), a settle hold keeps the session (endWaiters; a settle that timed out leaves its
// endWaiter behind, older than #1069, so such a session is never dropped: the safe side, verifier-unused1 L1), and every hand-out starts the window
// again. Shorter saves more of the YouTube download, which runs ahead of the upload: on the dev PC (40-70 MB/s down,
// ~12 up) both 60 s stops on staging came after ffmpeg had already finished (a 52 min and a 2 h 1080p video, 20:09Z and
// 20:13Z), so they saved only upload (~0.25 and ~2 GB), while two 15 s stops ended the download part way (~0.8 GB of
// ~3.8 GB, 20:24Z and 20:25Z). At 30 s, 1 of 3 stops ended it part way (20:36Z); the other two, 1 h 28-1 h 31 videos of
// ~1.5-1.7 GB, came after it had finished (22:55Z, 23:01Z), so on this line a 30 s stop mostly saves upload. Too early costs at most a rebuild: the Quest's next ask builds it again (wasIdle).
// Dropped, not failed: nothing is wrong with the video or the worker, so the next play may build it again at once
// (a failed session blocks that for RETRY_MS), and its files go. The video is remembered as dropped this way
// (wasIdle) for keepHours, so a Quest's next ask builds it at home again although it is marked uneven (src/server.js
// homeWhy); a PC's still goes to Tunelio, so there is no loop.

export class Home {
  constructor({ relay, dir, base = 'https://yt.japharsworld.com/home', enabled = false, dailyBuilds = 40, dailyMb = 10_000,
    hourBuilds = 0, hourMb = 0, hourMbExemptSeconds = 0, startGapMs = 0, av1GapMs = 0, av1HourBuilds = 4, refusedRecently = () => false, itemMaxMb = 0, keepHours = 12, maxGb = 8, freeFloorGb = 0, freeMb = null, readyMs = 30_000, segmentHoldMs = 20_000, startPrecise = false, seekWant = false, idleMs = 0, looserPercent = () => 0, tz = 'America/Chicago',
    now = () => Date.now(), log = () => {}, onEvent = () => {} }) {
    Object.assign(this, { relay, dir, base, enabled, dailyBuilds, dailyMb, hourBuilds, hourMb, hourMbExemptSeconds, startGapMs, av1GapMs, av1HourBuilds, refusedRecently, itemMaxMb, keepHours, maxGb, freeFloorGb, readyMs, segmentHoldMs, startPrecise, seekWant, idleMs, looserPercent, tz, now, log, onEvent });
    // The disk's free MB where the sessions are (injectable for tests); Infinity when it can't be read.
    this.freeMb = freeMb ?? (() => { try { const f = statfsSync(this.dir); return (f.bavail * f.bsize) / 1e6; } catch { return Infinity; } });
    this.freeCheckedMs = 0;
    this.daySavedMs = 0;
    this.sessions = new Map(); // "videoId@quality" → session
    this.byToken = new Map();  // token → session
    this.day = { date: '', builds: 0, mb: 0 };
    // Builds started in the last hour, { t, mb (expected), token }, and when the last one started: the burst limits
    // (#limit). Memory only: a restart forgets them, which at worst lets one more hour's worth through.
    this.recent = [];
    this.lastStartMs = -Infinity;
    this.uneven = new Map(); // video id → until (ms): its home playlist grew, so long plays of it go to Tunelio (giveUp)
    this.idle = new Map(); // video id → until (ms): its session was dropped unused (#1069), see wasIdle
    if (dir && enabled) { this.loading = true; this.#load(); this.loading = false; }
  }

  // Sessions, today's use and the uneven videos from before a restart. Folders without a readable meta.json are removed,
  // and so are sessions that failed (but for a cut_short one with files, set aside below) or were given up, and unfinished ones whose worker stream is gone (STALE_MS):
  // 2026-10-25, a session given up as uneven after 13 of a 90-minute video's segments came back after a deploy as
  // ready, and a Quest replay was sent to its ~65 s growing playlist, which never grew (6 of the 8 sessions on disk).
  #load() {
    mkdirSync(this.dir, { recursive: true });
    try { this.day = { date: '', builds: 0, mb: 0, ...JSON.parse(readFileSync(join(this.dir, 'day.json'), 'utf8')) }; } catch { /* none */ }
    try {
      for (const [id, until] of Object.entries(JSON.parse(readFileSync(join(this.dir, 'uneven.json'), 'utf8')))) {
        if (until > this.now()) this.uneven.set(id, until);
      }
    } catch { /* none */ }
    try {
      for (const [id, until] of Object.entries(JSON.parse(readFileSync(join(this.dir, 'idle.json'), 'utf8')))) {
        if (until > this.now()) this.idle.set(id, until);
      }
    } catch { /* none */ }
    let dropped = 0;
    for (const token of readdirSync(this.dir)) {
      if (!TOKEN.test(token)) continue;
      const folder = join(this.dir, token);
      try {
        const m = JSON.parse(readFileSync(join(folder, 'meta.json'), 'utf8'));
        const s = this.#session({ ...m, token });
        for (const f of readdirSync(folder)) if (SEGMENT.test(f)) { s.stored.add(f); s.mb += statSync(join(folder, f)).size / 1e6; s.last = Math.max(s.last, segIndex(f)); }
        try { this.#playlist(s, readFileSync(join(folder, 'index.m3u8'), 'utf8')); } catch { /* none yet */ }
        // A copy failed as cut_short, with files, is kept set aside (M1, verifier 2026-11-15): never offered to a new play
        // (not in sessions), only to players that hold its token, so a deploy doesn't cut them off before the cut;
        // counted as played for PLAYING_MS from the restart, then sweep() drops it once nobody fetches from it. Other
        // failures (given up, no room, worker failed) go as before.
        if (m.state === 'failed') {
          if (m.reason !== 'cut_short' || !s.stored.size) throw new Error('failed');
          Object.assign(s, { state: 'failed', reason: m.reason ?? null, endedMs: m.endedMs ?? 0, lastGetMs: this.now() });
          this.byToken.set(s.token, s);
          continue;
        }
        if (s.state !== 'ready') throw new Error('never ready');
        if (this.#stale(s)) throw new Error('stream gone');
        // Its last fetch comes back from meta.json (#session). A meta.json from before Everything-is-OK#1011 has none:
        // counted as played from the restart, as a cut_short one is, so the deploy that brings the field cuts no paused
        // play off. Every meta.json written since has it (0 when nobody fetched), and the stamp is written at once: a
        // crash before the first clean shutdown would otherwise read "no field" again and stamp it again (service-home1's
        // probe, 2026-11-23). So this is that one restart only.
        if (m.lastGetMs == null) { s.lastGetMs = this.now(); this.#saveMeta(s); }
        this.sessions.set(`${s.id}@${s.quality}`, s);
        this.byToken.set(s.token, s);
      } catch { rmSync(folder, { recursive: true, force: true }); dropped++; }
    }
    if (this.byToken.size || dropped) this.log({ event: 'home_loaded', sessions: this.byToken.size, dropped, storedMb: Math.round(this.#storedMb()), maxGb: this.maxGb });
  }

  #session(f) {
    return { token: f.token, id: f.id, quality: f.quality, seconds: f.seconds ?? 0, worker: f.worker ?? null, state: 'building',
      startedMs: f.startedMs ?? this.now(), readyMs: 0, endedMs: 0, lastPutMs: f.lastPutMs ?? 0, ended: false, mb: 0, segments: 0,
      listed: [], listedSeconds: 0, stored: new Set(), reason: null, waiters: [], endWaiters: [], segmentWaiters: new Map(),
      firstSegmentMs: 0, firstServed: null, lastGetMs: f.lastGetMs ?? 0, why: f.why ?? null, want: null, last: -1,
      // #1069: when a PC player (or a PC visitor's tablet status) was moved off it (markUneven; saved, so a restart keeps it), and when it was last handed
      // to anyone (used(); not saved: a reloaded session gets a whole idleMs from the restart).
      leftMs: f.leftMs ?? 0, handedMs: this.now(),
      // What meta.json holds now (#saveMeta), so each throttle compares with what a restart would read back.
      putSavedMs: f.lastPutMs ?? 0, getSavedMs: f.lastGetMs ?? 0 };
  }

  // Not finished, and no upload for STALE_MS: nothing will arrive any more.
  #stale(s) { return !s.ended && this.now() - (s.lastPutMs || s.startedMs) > STALE_MS; }

  // The session's why (server.js startHome) is saved with it, so leaveHome still knows a reloaded long play.
  save(s) { this.#saveMeta(s); }
  // Written to meta.json.tmp and renamed over meta.json, as #write does for the media: a meta.json cut short by a crash
  // would make #load delete the whole folder, and since #1011 it is written all through a play, not only while uploading.
  // A leftover meta.json.tmp is never read; a folder with only that has no meta.json and goes on load, as before. Sync and
  // caught: a failed write (the folder gone) never fails the upload or the player's fetch that caused it.
  #saveMeta(s) {
    const meta = { id: s.id, quality: s.quality, seconds: s.seconds, worker: s.worker, startedMs: s.startedMs, lastPutMs: s.lastPutMs,
      lastGetMs: s.lastGetMs, why: s.why ?? null, ...(s.leftMs ? { leftMs: s.leftMs } : {}), ...(s.state === 'failed' ? { state: 'failed', reason: s.reason, endedMs: s.endedMs } : {}) };
    const path = join(this.dir, s.token, 'meta.json');
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(meta));
      renameSync(`${path}.tmp`, path);
      s.putSavedMs = meta.lastPutMs;
      s.getSavedMs = meta.lastGetMs;
    } catch { /* folder gone */ }
  }
  #saveUneven() { try { writeFileSync(join(this.dir, 'uneven.json'), JSON.stringify(Object.fromEntries(this.uneven))); } catch { /* no dir */ } }
  #saveIdle() { try { writeFileSync(join(this.dir, 'idle.json'), JSON.stringify(Object.fromEntries(this.idle))); } catch { /* no dir */ } }
  #saveDay() { this.daySavedMs = this.now(); try { writeFileSync(join(this.dir, 'day.json'), JSON.stringify(this.day)); } catch { /* no dir */ } }
  // Today's use as it grows: at most every DAY_SAVE_MS while segments arrive. A predicted playlist goes up once at the
  // start, so its MB were saved only when the next session started, and a deploy mid-build lost them (up to ~7 GB for
  // a 4 h 1080p build, 2026-10-27). flush() saves the rest on shutdown (server.js, SIGTERM).
  #saveDaySoon() { if (this.now() - this.daySavedMs >= DAY_SAVE_MS) this.#saveDay(); }
  // The sessions' last fetches too (GET_SAVE_MS), so the next start knows them exactly.
  flush() {
    if (!(this.dir && this.enabled)) return;
    for (const s of this.byToken.values()) if (s.lastGetMs > s.getSavedMs) this.#saveMeta(s);
    this.#saveDay();
  }

  // The day the caps count: the reporting time zone's (METRICS_TZ), the day the metrics, the dashboard and the daily
  // report use. It was the UTC date, which rolled over at 19:00 Chicago (2026-10-27: the dashboard's "today" read 0
  // at 19:2x and looked like a restart had reset the count).
  #today() {
    const d = dayOf(this.now(), this.tz);
    if (this.day.date !== d) this.day = { date: d, builds: 0, mb: 0, cacheHits: 0, cacheMb: 0 };
    return this.day;
  }

  // The worker that would build a new session, or null: off, no media worker online, today's cap reached, or every
  // worker already runs as many streams as it takes (the mediaMax it announces, RELAY_MEDIA_MAX: 4 at home). Without
  // that last check a fifth stream went to a 4-stream worker and only its "busy" answer sent the play on to Tunelio,
  // after the player's hold. The one with the most free streams first.
  // av1: the build is for an AV1 play (Everything-is-OK#764), which may start inside the start gap (limit).
  worker({ av1 = false } = {}) {
    if (!this.enabled || !this.relay?.enabled) return null;
    if (this.limit({ av1 })) return null;
    const max = this.relay.mediaMax?.() ?? {};
    let best = null, left = 0;
    for (const n of this.relay.capable?.('media') ?? []) {
      const l = (max[n] ?? Infinity) - this.#active(n);
      if (l > left) { best = n; left = l; }
    }
    return best;
  }
  // Streams a worker runs now: its sessions still building or uploading (not ended, failed or stale).
  #active(worker) {
    let n = 0;
    for (const s of this.byToken.values()) if (s.worker === worker && s.state !== 'failed' && !s.ended && !this.#stale(s)) n++;
    return n;
  }
  // Home's load for routing and /ops/state: streams running and the streams the online media workers take (null when
  // one of them announced no limit), and whether a new session could start now.
  load() {
    const workers = this.enabled && this.relay?.enabled ? this.relay.capable?.('media') ?? [] : [];
    const max = this.relay?.mediaMax?.() ?? {};
    const active = workers.reduce((n, w) => n + this.#active(w), 0);
    const total = workers.every((w) => max[w] != null) ? workers.reduce((n, w) => n + max[w], 0) : null;
    return { active, max: total, free: Boolean(this.worker()) };
  }
  // The limits in force now: the settings, or looserPercent() looser while Tunelio is down (Everything-is-OK#1165, set by
  // src/server.js: HOME_DOWN_LOOSER_PERCENT). Builds are rounded down (8 at 25 % is 10, 9 is 11); 0 (off) stays 0. The
  // AV1 gap and hammering() keep their own numbers: they say how hard home pulls on YouTube, whatever Tunelio does.
  limits() {
    const p = 100 + (this.looserPercent() || 0);
    return { dailyBuilds: Math.floor(this.dailyBuilds * p / 100), dailyMb: this.dailyMb * p / 100,
      hourBuilds: Math.floor(this.hourBuilds * p / 100), hourMb: this.hourMb * p / 100, startGapMs: this.startGapMs * 100 / p };
  }
  capped() { const d = this.#today(), l = this.limits(); return d.builds >= l.dailyBuilds || d.mb >= l.dailyMb; }

  // Bursts (Everything-is-OK#576, owner 2026-11-06): the home IP's first bot refusals (2026-11-06 07:23Z) came after
  // 15 builds and 44.7 GB in seven hours, one video 20.6 GB, two builds a second apart. So besides the daily caps a new
  // build waits for room in a rolling hour (hourBuilds builds, hourMb expected MB) and starts at least startGapMs after
  // the last one; a play that meets a limit goes to Tunelio (owner 2026-11-04: shift load, don't answer busy).
  // → null, or why no new build may start now: 'day', 'hour' or 'gap'.
  // av1 (Everything-is-OK#764, owner 2026-11-13 "D A unless we're hammering then E"): a build for an AV1 play, whose
  // players have no other source they can play (a Quest can't decode AV1; a PC's AVPro shows no frame of it), may start
  // inside the gap unless home is hammering YouTube (hammering). Only the gap: the day, the hour and the slots still hold.
  // Staging 2026-11-13 23:29Z: a queue warm's build 11 s and 23 s before a Quest's and a PC's AV1 play left the Quest on
  // Tunelio's AV1 HLS and the PC (its 720p AV1 too) on the youtube.com 302, and the room never played.
  limit({ av1 = false } = {}) {
    if (this.capped()) return 'day';
    const h = this.#hour(), l = this.limits();
    // The hour's MB is checked per video (blocks), so the videos exempt from it are never held back by it.
    if (l.hourBuilds > 0 && h.builds >= l.hourBuilds) return 'hour';
    if (l.startGapMs > 0 && this.now() - this.lastStartMs < l.startGapMs && !(av1 && !this.hammering())) return 'gap';
    return null;
  }
  // Whether home is pulling hard on YouTube now, so an AV1 play keeps the start gap (owner's OK of the thresholds,
  // 2026-11-13, #764): a real download (not a cache upload, which leaves `recent` and gives the gap back) started in the
  // last av1GapMs (HOME_AV1_GAP_SECONDS, 10; 0 turns the AV1 exception off), so two downloads never start closer than
  // that (#576's refusals came after two builds a second apart); av1HourBuilds (4) or more real downloads in the rolling
  // hour, twice #576's pace (15 builds in 7 h before the refusals); or a bot, rate or potoken refusal at home in the last
  // 15 min (refusedRecently, the server's RefusalWatch window).
  hammering() {
    if (!(this.av1GapMs > 0)) return true;
    if (this.now() - this.lastStartMs < this.av1GapMs) return true;
    if (this.av1HourBuilds > 0 && this.#hour().builds >= this.av1HourBuilds) return true;
    return Boolean(this.refusedRecently());
  }
  #hour() {
    const t = this.now();
    while (this.recent.length && t - this.recent[0].t >= 3600_000) this.recent.shift();
    return { builds: this.recent.length, mb: this.recent.reduce((n, r) => n + r.mb, 0) };
  }
  // The MB a build of this video at this quality is expected to download (its length at the quality's high-end rate).
  expectedMb(data, quality) { return (data.seconds ?? 0) * mbPerSecond(quality); }
  // What keeps this video from a new home build now, beyond limit(): 'hour' when its expected MB would take the hour
  // over hourMb (an empty hour takes any build); null otherwise. Videos of hourMbExemptSeconds and longer skip this
  // check: Tunelio fails on them (Everything-is-OK#577, 2026-11-06: an 11.9 h video 413 after 72 s, a 10 h one timed
  // out at 106 s), so holding them back from home would leave youtube.com's 360p. They still count in the hour and
  // meet hourBuilds and the gap.
  // With itemMaxMb set (HOME_ITEM_TOO_BIG=tunelio, the owner's pick of 2026-11-06, switchable while #577 is decided):
  // 'big' first, for a video over it at this quality, which then isn't built at home at all.
  blocks(data, quality) {
    if (this.itemMaxMb > 0 && this.expectedMb(data, quality) > this.itemMaxMb) return 'big';
    if (this.hourMbExemptSeconds > 0 && (data.seconds ?? 0) >= this.hourMbExemptSeconds) return null;
    const hour = this.#hour(), { hourMb } = this.limits();
    if (hourMb > 0 && hour.builds > 0 && hour.mb - this.#droppedHourMb(data, quality) + this.expectedMb(data, quality) > hourMb) return 'hour';
    return null;
  }
  // The hour's MB of this video's build at this quality that was dropped unused (#1069) and is still in the hour: its
  // rebuild takes that MB over (start) instead of being charged a second time (coordinator, 2026-11-27: staging's late
  // Quest ask at 23:04Z was refused by the hour, 13193 of 15000 MB, with the dropped build's 2999 expected MB in it).
  #droppedHourMb(data, quality) {
    const key = `${data.id}@${quality}`;
    return this.recent.reduce((n, r) => n + (r.dropped === key ? r.mb : 0), 0);
  }

  peek(data, quality) {
    const s = this.sessions.get(`${data.id}@${quality}`);
    if (!s) return null;
    if (s.state === 'failed' && this.now() - s.endedMs > RETRY_MS) return null;
    if (s.state !== 'failed' && this.now() - (s.lastPutMs || s.startedMs) > this.keepHours * 3600_000) return null;
    if (s.state === 'ready' && this.#stale(s)) return null; // its stream died part way: start again rather than reuse it
    return s;
  }

  // A session given up for Tunelio because its playlist grows (keyframes at scene cuts): Media Foundation plays a growing
  // playlist as live, reloading it every few seconds, for the minutes until it ends (#127, 2026-10-24: FRONTLINE PBS,
  // 1 h 53 min, 137 s; 20 of 22 home streams since 2026-10-23 grew). The video is remembered for keepHours, so its next
  // plays don't try home first. The worker stops at its next upload (410).
  giveUp(s, reason = 'uneven') {
    this.uneven.set(s.id, this.now() + this.keepHours * 3600_000);
    this.#saveUneven();
    s.state = 'failed';
    s.reason = reason;
    s.endedMs = this.now();
    this.#saveMeta(s);
    this.onEvent(reason);
    this.log({ event: 'home_failed', id: s.id, quality: s.quality, reason, ms: s.endedMs - s.startedMs });
    this.#wake(s);
  }
  // The same memory without ending the session: with HOME_ANDROID_GROWING a Quest may be on the growing playlist when a
  // PC player of the video leaves for Tunelio (src/server.js leaveHome), so the session keeps going for it (world #250,
  // 2026-10-27: three plays given up that way within 21 minutes on prod; the worker's next upload got 410 and the
  // Quest froze at the last segment it had, 45 s of seg1 404s the last time).
  // Each session a PC was moved off (a play, or a PC visitor's tablet status: leaveHome count:false) is stamped (leftMs,
  // #1069), also when its video was already known uneven: a Quest's
  // new build of such a video (wasIdle) meets PC players too.
  markUneven(s) {
    if (!s.leftMs) { s.leftMs = this.now(); this.#saveMeta(s); }
    if (this.isUneven(s)) return;
    this.uneven.set(s.id, this.now() + this.keepHours * 3600_000);
    this.#saveUneven();
    this.onEvent('uneven');
    this.log({ event: 'home_uneven', id: s.id, quality: s.quality, kept: true, ms: this.now() - s.startedMs });
  }
  isUneven(data) {
    const until = this.uneven.get(data.id);
    if (until && until < this.now()) { this.uneven.delete(data.id); this.#saveUneven(); }
    return Boolean(until && until >= this.now());
  }
  // The video's last session was dropped unused (#1069) in the last keepHours: not unplayable, so a client that may play
  // a growing home build (a Quest's .m3u8 ticket with HOME_ANDROID_GROWING) gets a home build again (src/server.js homeWhy).
  wasIdle(data) {
    const until = this.idle.get(data.id);
    if (until && until < this.now()) { this.idle.delete(data.id); this.#saveIdle(); }
    return Boolean(until && until >= this.now());
  }

  // The session was just handed to someone (a home answer or pin sent to a player, a tablet status that returned it): its idle time starts again.
  used(s) { if (s) s.handedMs = this.now(); }

  // A session a PC was moved off that nobody has used (see the top): → true when idleMs has passed.
  #unused(s) {
    if (!(this.idleMs > 0) || !s.leftMs || s.lastGetMs > 0 || s.ended || s.state !== 'ready' || s.endWaiters.length || s.waiters.length) return false;
    return this.now() - Math.max(s.leftMs, s.readyMs, s.handedMs) >= this.idleMs;
  }
  // Dropped (see the top). The day counts the build's EXPECTED MB (#expectedMb: its length at MB_PER_SECOND, 0.57 MB/s,
  // the 1080p rate, at EVERY quality, so a 720p build counts 1.5x its own rate's estimate, 4104 MB for 2 h where its hour
  // entry is 2736 (verifier-unused1, M2: kept, the safe side); or its listed segments at the rate of those here), not what it really downloaded, which the server can't see:
  // the worker's download runs ahead of its upload (40-70 MB/s down against ~12 up, the dev PC, 2026-11-27). That is a
  // deliberate safe-side overcount (coordinator, 2026-11-27: the cap protects the home address): staging's two 60 s
  // stops counted 1776 and 4129 MB where the real copies were ~842 and ~2565 MB, 1.6-2.1x (a whole build counts its real
  // stored MB). A rebuild then adds its own real MB to the day: the day counts both, on the same safe side. The hour
  // keeps the build and its expected MB, as before, but a rebuild of the same video and quality inside that hour takes
  // those MB over rather than adding its own (blocks, start), so the hour never holds two expected builds of one video.
  // Two real downloads then hold one expected build of MB: repeated drop/rebuild cycles are bounded by hourBuilds, the
  // start gap and the day caps (which count both), not by the hour's MB.
  #dropUnused(s) {
    const t = this.now();
    const expected = this.#expectedMb(s);
    if (!s.cached) { const d = this.#today(); d.mb += Math.max(0, expected - s.mb); this.#saveDay(); }
    const entry = this.recent.find((r) => r.token === s.token);
    if (entry) entry.dropped = `${s.id}@${s.quality}`;
    this.idle.set(s.id, t + this.keepHours * 3600_000);
    this.#saveIdle();
    this.onEvent('idle');
    this.log({ event: 'home_idle', id: s.id, quality: s.quality, why: s.why ?? undefined, idleS: Math.round((t - Math.max(s.leftMs, s.readyMs, s.handedMs)) / 1000),
      ms: t - s.startedMs, mb: Math.round(s.mb), expectedMb: Math.round(expected), segments: s.stored.size, listed: s.segments });
    // Anyone still holding the object (a pin, a hold) sees it gone: pinned() and peek() then decide afresh.
    s.state = 'failed';
    s.reason = 'idle';
    s.endedMs = t;
    for (const [, ws] of s.segmentWaiters) for (const w of ws) w();
    s.segmentWaiters.clear();
    this.#wake(s);
    this.#drop(s);
  }

  // A usable session for the same video at another quality, ready ones first: what a play keeps when the room's new
  // quality can't be built at home (Everything-is-OK#127, 2026-10-24: the room went to 1080p during a 3.5 h home play,
  // the worker answered "busy", and the player was held 91 s for a 4 GB Tunelio build, then sent to youtube.com).
  other(data, quality) {
    let best = null;
    for (const s of this.sessions.values()) {
      if (s.id !== data.id || s.quality === quality) continue;
      const p = this.peek(data, s.quality);
      if (!p || p.state === 'failed') continue;
      if (!best || (p.state === 'ready' && best.state !== 'ready')) best = p;
    }
    return best;
  }

  // The session for a video, started if there is none (and a worker is free and under the cap); null otherwise.
  // av1: for an AV1 play, which may start inside the start gap (limit, #764).
  start(data, quality, { av1 = false } = {}) {
    const hit = this.peek(data, quality);
    if (hit) return hit;
    const worker = this.worker({ av1 });
    if (!worker) {
      const why = this.enabled ? this.limit({ av1 }) : null;
      if (why) this.onEvent(why === 'day' ? 'capped' : why === 'hour' ? 'capped_hour' : 'spaced');
      return null;
    }
    // Why the last start() made no session though a worker was free: 'big' or 'hour' (blocks) or 'room' (#room), so the
    // server remembers only a room refusal for the video (src/server.js startHome homeRefused).
    this.refusal = this.blocks(data, quality);
    if (this.refusal) { if (this.refusal === 'hour') this.onEvent('capped_hour'); return null; }
    const expected = this.expectedMb(data, quality);
    // The old session for this video and quality (failed, stale or past keepHours: peek didn't take it) makes way. One
    // a player fetched from in the last PLAYING_MS is only set aside: its token and files stay, so that player plays on
    // to where it ends, and sweep() drops it once nobody is on it (verifier 2026-11-15, M1: since #781 a failed session
    // can have players, and a late joiner, a Resync or a pin re-plan 60 s later deleted it under them).
    const old = this.sessions.get(`${data.id}@${quality}`);
    if (old && this.#playing(old)) {
      this.sessions.delete(`${data.id}@${quality}`);
      this.log({ event: 'home_set_aside', id: old.id, quality, state: old.state, reason: old.reason ?? undefined });
    } else this.#drop(old);
    const s = this.#session({ token: randomBytes(9).toString('hex'), id: data.id, quality, seconds: data.seconds ?? 0, worker });
    this.sessions.set(`${s.id}@${quality}`, s);
    this.byToken.set(s.token, s);
    this.sweep(); // with the new build's expected size counted, so room is made before it grows
    if (!this.#room()) {
      this.refusal = 'room';
      this.#drop(s);
      this.onEvent('no_room');
      return null;
    }
    this.#today().builds++;
    this.#saveDay();
    // An AV1 build let through the start gap (#764): logged with how long after the last real download it started.
    if (av1 && this.now() - this.lastStartMs < this.limits().startGapMs) this.log({ event: 'home_av1_gap', id: s.id, quality, afterMs: this.now() - this.lastStartMs });
    // A rebuild of a build dropped unused (#1069): the dropped build's MB move to this one, so the hour holds one expected
    // build of the video, counted from now; the dropped entry stays a build (0 MB) for hourBuilds, the gap and av1. If
    // this build turns out a cache upload (put), they go back to the dropped entry, which did download from YouTube.
    for (const r of this.recent) {
      if (r.dropped === `${s.id}@${quality}` && !r.movedTo) Object.assign(r, { movedTo: s.token, movedMb: r.mb, mb: 0 });
    }
    this.recent.push({ t: this.now(), mb: expected, token: s.token });
    this.lastStartMs = this.now();
    this.onEvent('start');
    mkdirSync(join(this.dir, s.token), { recursive: true });
    this.#saveMeta(s);
    this.relay.run({ kind: 'media', videoId: s.id, quality, token: s.token, seconds: s.seconds }, { worker, timeoutMs: this.readyMs })
      .catch((err) => { if (s.state === 'building') this.#fail(s, err?.code ?? 'worker_failed', String(err?.message ?? err)); });
    return s;
  }

  #fail(s, reason, message = '') {
    s.state = 'failed';
    s.reason = reason;
    s.endedMs = this.now();
    this.#saveMeta(s);
    this.onEvent('failed', { id: s.id }); // the id for the once-per-video count only (src/videofail.js, #967)
    this.log({ event: 'home_failed', id: s.id, quality: s.quality, reason, ms: s.endedMs - s.startedMs, message: message.slice(0, 200) });
    this.#wake(s);
  }

  #wake(s) { for (const w of s.waiters) w(); s.waiters = []; if (s.state === 'failed') { for (const w of s.endWaiters) w(); s.endWaiters = []; } }

  // When the rest of a ready session's growing playlist is due (ms, at its upload rate so far), or null when not known.
  eta(s) {
    if (s.state !== 'ready' || s.endlist || !s.seconds || !s.firstSegmentMs || !s.listedSeconds) return s.endlist ? 0 : null;
    const elapsed = this.now() - s.firstSegmentMs;
    if (s.segments < 8 || elapsed < 1000) return null; // too little to tell a rate from
    const rate = s.listedSeconds / elapsed; // video seconds uploaded per ms
    return Math.max(0, (s.seconds - s.listedSeconds) / rate);
  }

  // A player is about to get a session that is ready but whose playlist is still growing. A growing (EVENT) playlist
  // is opened as live by Media Foundation, at its end and with the clock from 0 (2026-10-23, Everything-is-OK#111:
  // "Sleep Is Your Superpower" opened with 101 of 251 segments listed, picture ~7 min ahead of the captions, ENDLIST
  // 6 s later). So when the rest is due within maxMs, wait for it: the player then gets the finished playlist, plays
  // from 0 and has the seek bar. → true when the session ended by then.
  async settle(s, maxMs) {
    if (s.ended || s.endlist || s.state !== 'ready' || !(maxMs > 0)) return s.ended;
    const eta = this.eta(s);
    if (eta == null || eta > maxMs) return false;
    const started = this.now();
    await new Promise((resolve) => {
      const timer = setTimeout(done, Math.min(maxMs, eta * 1.5 + 2000));
      function done() { clearTimeout(timer); resolve(); }
      s.endWaiters.push(done);
    });
    this.onEvent(s.ended ? 'settled' : 'settle_timeout');
    this.log({ event: 'home_settle', id: s.id, quality: s.quality, ms: this.now() - started, ended: s.ended, eta: Math.round(eta) });
    return s.ended;
  }

  // Resolves when the session is ready or failed, or after holdMs.
  wait(s, holdMs = Infinity) {
    if (s.state !== 'building') return Promise.resolve(s);
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { if (timer) clearTimeout(timer); resolve(s); };
      s.waiters.push(done);
      if (Number.isFinite(holdMs)) timer = setTimeout(done, Math.max(0, holdMs));
    });
  }

  // The segment players wait for that the worker should send next (see the top), or null. The newest want first; once
  // it is here, any other segment a player is still held for that isn't next in line (two players at different points:
  // the one whose want was overwritten would wait the full hold otherwise; phase 1 review, 2026-10-30).
  want(token) {
    const s = this.byToken.get(token);
    if (!s || !this.seekWant) return null;
    if (s.want != null && !s.stored.has(`seg${s.want}.ts`)) return s.want;
    let other = null;
    for (const file of s.segmentWaiters.keys()) if (!s.stored.has(file) && this.#far(s, segIndex(file)) && s.listed.includes(file)) other = segIndex(file);
    return other;
  }

  // Not among the next segments in line (WANT_AHEAD).
  #far(s, n) { return n > s.last + WANT_AHEAD || n < s.last; }

  url(s) { return `${this.base}/${s.token}/index.m3u8`; }

  // A playlist from the worker (or from disk): which segments it lists, ready at the first one, ended when complete.
  #playlist(s, text, failed = false) {
    const before = s.listed.length, beforeSeconds = s.listedSeconds;
    const lines = text.split(/\r?\n/).filter(Boolean);
    s.listed = lines.filter((l) => !l.startsWith('#'));
    s.listedSeconds = lines.reduce((a, l) => a + (Number(/^#EXTINF:([\d.]+)/.exec(l)?.[1]) || 0), 0);
    s.segments = s.listed.length;
    s.endlist = lines.includes('#EXT-X-ENDLIST');
    if (s.state === 'building' && s.segments > 0 && s.stored.size > 0) {
      s.state = 'ready';
      s.readyMs = this.now();
    }
    // Fewer segments than before, closed, and SHORT_S (10 s) or more shorter: the worker cut a predicted (whole) playlist
    // back to what it uploaded after failing part way (relay/media.js closedAt). Players already on it end there; the
    // session is failed, not done, so the next play starts over instead of getting the short copy (coordinator,
    // 2026-10-27). By running time, not by count (Everything-is-OK#780, review 2026-11-15): a whole build can have fewer
    // segments than predicted (a `dur=` past the media's end adds a tail segment; a median GOP below the real one adds one
    // per GOP of drift), and its real playlist, as long as the video, was failed here and rebuilt on every play. A real cut
    // under SHORT_S is taken as done: the video ends up to 10 s early, the rule the worker cache already uses. That
    // comparison is the fallback for a worker that doesn't say: a worker that knows its copy isn't whole marks the closing
    // playlist failed (x-media-failed, #781), a growing one too, and a session already ended as done is then failed too.
    // A player already on it keeps what is here and ends at the cut; the next play builds it again.
    if (s.endlist && (failed || (s.segments < before && s.listedSeconds < beforeSeconds - SHORT_S)) && !this.loading && s.state !== 'failed') {
      this.#fail(s, 'cut_short', failed ? `worker: not whole, ${s.segments} segments` : `${s.segments} of ${before} segments`);
      for (const [file, ws] of s.segmentWaiters) if (!s.stored.has(file)) { for (const w of ws) w(); s.segmentWaiters.delete(file); }
      return;
    }
    this.#checkEnded(s);
  }

  #checkEnded(s) {
    if (s.ended || !s.endlist || !s.listed.every((f) => s.stored.has(f))) return;
    s.ended = true;
    s.endedMs = this.now();
    for (const w of s.endWaiters) w();
    s.endWaiters = [];
    if (!this.loading) this.log({ event: 'home_done', id: s.id, quality: s.quality, ms: s.endedMs - s.startedMs, mb: Math.round(s.mb), segments: s.segments });
    // Segments a player is still waiting for that the final playlist doesn't list will not come.
    for (const [file, ws] of s.segmentWaiters) if (!s.stored.has(file)) { for (const w of ws) w(); s.segmentWaiters.delete(file); }
  }

  // A worker's upload. → HTTP status: 204 stored, 400 bad name or playlist, 410 no such session any more, or one nobody
  // uses (#1069; the worker stops), 413 too large. cached: uploaded from the worker's own cache (relay/cache.js), not downloaded from YouTube,
  // so it counts as a cache hit and its MB as cacheMb, not against dailyBuilds / dailyMb.
  // failed: the worker's closing playlist of a copy that isn't whole (x-media-failed, Everything-is-OK#781).
  put(token, file, body, { cached = false, failed = false } = {}) {
    const s = this.byToken.get(token);
    if (!s || s.state === 'failed') return 410;
    if (this.#unused(s)) { this.#dropUnused(s); return 410; } // nobody uses it: the worker stops (#1069)
    if (cached && !s.cached) {
      s.cached = true;
      const d = this.#today();
      d.builds = Math.max(0, d.builds - 1);
      d.cacheHits = (d.cacheHits ?? 0) + 1;
      // From the worker's own cache: nothing asked of YouTube, so it leaves the hour's count too. A dropped build's MB it
      // took over (start, #1069) go back to that build.
      for (const r of this.recent) if (r.movedTo === s.token) { r.mb = r.movedMb; delete r.movedTo; delete r.movedMb; }
      this.recent = this.recent.filter((r) => r.token !== s.token);
      // ...and gives the start gap back (Everything-is-OK#764): the gap spaces YouTube downloads from the home IP, and this
      // one asked nothing of YouTube. It runs from the last real download still in the hour instead. Staging 2026-11-13
      // 23:29Z: a queue warm's build, ready in 607 ms (a cache upload, inferred), held the gap, so a Quest's and a PC's AV1
      // play 11 s and 23 s later found no worker: the Quest got Tunelio's AV1 HLS, the PC the youtube.com 302.
      this.lastStartMs = this.recent.reduce((m, r) => Math.max(m, r.t), -Infinity);
      this.onEvent('cache_hit');
    }
    if (file === 'index.m3u8') {
      const text = body.toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines[0] !== '#EXTM3U' || lines.some((l) => !l.startsWith('#') && !SEGMENT.test(l))) return 400;
      this.#write(s, file, Buffer.from(text));
      const was = s.state;
      this.#playlist(s, text, failed);
      if (was === 'building' && s.state === 'ready') this.#ready(s);
      return 204;
    }
    if (!SEGMENT.test(file)) return 400;
    if (body.length > MAX_SEGMENT_BYTES) return 413;
    if (this.freeFloorGb > 0 && this.now() - this.freeCheckedMs >= FREE_CHECK_MS) {
      this.freeCheckedMs = this.now();
      // Under half the floor while building: finished sessions out first; if that isn't enough, this build stops (410)
      // rather than fill the disk. Players on it get what is here.
      if (this.freeMb() < this.freeFloorGb * 500 && !this.#evictFor(() => this.freeMb() >= this.freeFloorGb * 500)) {
        this.onEvent('no_room');
        this.#fail(s, 'no_room', `${Math.round(this.freeMb())} MB free`);
        return 410;
      }
    }
    this.#write(s, file, body);
    if (!s.stored.has(file)) {
      s.stored.add(file);
      s.firstSegmentMs ||= this.now();
      s.mb += body.length / 1e6;
      const d = this.#today();
      if (s.cached) d.cacheMb = (d.cacheMb ?? 0) + body.length / 1e6; else d.mb += body.length / 1e6;
      this.#saveDaySoon();
    }
    s.last = segIndex(file);
    if (s.want === s.last) s.want = null;
    const ws = s.segmentWaiters.get(file);
    if (ws) { s.segmentWaiters.delete(file); for (const w of ws) w(); }
    if (s.state === 'building' && s.segments > 0) { s.state = 'ready'; s.readyMs = this.now(); this.#ready(s); }
    this.#checkEnded(s);
    return 204;
  }

  #ready(s) {
    this.onEvent('ready', { ms: s.readyMs - s.startedMs });
    this.log({ event: 'home_ready', id: s.id, quality: s.quality, ms: s.readyMs - s.startedMs, seconds: s.seconds });
    this.#wake(s);
  }

  #write(s, file, body) {
    const path = join(this.dir, s.token, file);
    mkdirSync(join(this.dir, s.token), { recursive: true });
    writeFileSync(`${path}.tmp`, body);
    renameSync(`${path}.tmp`, path);
    s.lastPutMs = this.now();
    if (file === 'index.m3u8') { this.#saveMeta(s); this.#saveDay(); }
    // A predicted playlist goes up once and the segments follow for minutes: lastPutMs reaches meta.json at least every
    // 30 s, so a restart doesn't take a live stream for a dead one (STALE_MS). Counted from the lastPutMs meta.json holds,
    // not from when it was last written: a write for a fetch (file(), #1011) carries an older lastPutMs, and counting from
    // it left a live build looking dead on reload (seed 1315 of the property test, 2026-11-23).
    else if (s.lastPutMs - s.putSavedMs > 30_000) this.#saveMeta(s);
  }

  // A file for a player: { body, type } or null. A segment that isn't here yet is waited for up to segmentHoldMs while
  // the session is still uploading. The playlist gets absolute links (AVPro resolves relative ones against the ticket
  // URL it was handed, fe6612a) and a start at 0; exactly 0 (PRECISE=YES) on a growing playlist with startPrecise
  // (HOME_ANDROID_GROWING, world #250): ExoPlayer otherwise starts one without ENDLIST at its live edge.
  async file(token, file) {
    const s = this.byToken.get(token);
    if (!s || !(file === 'index.m3u8' || SEGMENT.test(file))) return null;
    s.lastGetMs = this.now();
    if (s.lastGetMs - s.getSavedMs >= GET_SAVE_MS) this.#saveMeta(s); // who is watching survives a restart (#1011)
    if (file !== 'index.m3u8' && !s.stored.has(file) && !s.ended && s.state !== 'failed') {
      const n = segIndex(file);
      // Only a segment the playlist lists: one past the end or never listed will not come.
      if (this.seekWant && this.#far(s, n) && s.want !== n && s.listed.includes(file)) {
        s.want = n;
        this.log({ event: 'home_want', ses: s.token.slice(0, 4), quality: s.quality, seg: n, top: s.last });
      }
      await new Promise((resolve) => {
        const ws = s.segmentWaiters.get(file) ?? [];
        // A hold that runs out leaves the list, so want() never names a segment nobody waits for any more.
        const timer = setTimeout(() => {
          const left = (s.segmentWaiters.get(file) ?? []).filter((w) => w !== done);
          if (left.length) s.segmentWaiters.set(file, left); else s.segmentWaiters.delete(file);
          resolve();
        }, this.segmentHoldMs);
        function done() { clearTimeout(timer); resolve(); }
        ws.push(done);
        s.segmentWaiters.set(file, ws);
      });
    }
    let body;
    try { body = readFileSync(join(this.dir, s.token, file)); } catch { return null; }
    if (file !== 'index.m3u8') {
      // Which segment a session's first player started on (seg0 = from the start; Everything-is-OK#111).
      if (!s.firstServed) { s.firstServed = file; this.log({ event: 'home_first_segment', id: s.id, quality: s.quality, file, ended: s.ended }); }
      return { body, type: 'video/mp2t' };
    }
    // A finished growing playlist is served as VOD: ffmpeg keeps PLAYLIST-TYPE:EVENT after ENDLIST, and Media Foundation
    // never seeks in it (2026-10-24, #128: a late joiner on a finished EVENT playlist snapped back to 0:00 at every sync
    // seek, while ffmpeg seeks it fine: PTS and EXTINFs match). The predicted whole playlists are VOD already.
    let text = body.toString('utf8').split(/\r?\n/)
      .map((l) => (l && !l.startsWith('#') ? `${this.base}/${s.token}/${l}` : l))
      .join('\n').replace('#EXTM3U', `#EXTM3U\n#EXT-X-START:TIME-OFFSET=0${this.startPrecise && !s.ended ? ',PRECISE=YES' : ''}`);
    if (s.ended) text = text.replace('#EXT-X-PLAYLIST-TYPE:EVENT', '#EXT-X-PLAYLIST-TYPE:VOD');
    return { body: Buffer.from(text), type: 'application/vnd.apple.mpegurl' };
  }

  // A player fetched from it in the last PLAYING_MS.
  #playing(s, now = this.now()) { return s.lastGetMs > 0 && now - s.lastGetMs < PLAYING_MS; }

  #drop(s) {
    if (!s) return;
    this.byToken.delete(s.token);
    if (this.sessions.get(`${s.id}@${s.quality}`) === s) this.sessions.delete(`${s.id}@${s.quality}`);
    try { rmSync(join(this.dir, s.token), { recursive: true, force: true }); } catch { /* gone */ }
  }

  #storedMb() { return [...this.byToken.values()].reduce((n, s) => n + s.mb, 0); }

  // What a session will take on disk: an unfinished one counts its expected final size, not what is here yet. Counting
  // only the files let a long build grow past the cap between sweeps (prod 2026-10-28 21:48–21:53Z: a 4.5 h 1080p build
  // grew ~5 GB after the sweep at its start, and the Linode's / reached 90.6 % with the cache at its 12 GB cap). From
  // its own segments once the whole playlist is listed (the worker uploads it up front), else its length at MB_PER_SECOND.
  #expectedMb(s) {
    if (s.ended || s.state === 'failed' || this.#stale(s)) return s.mb;
    const est = s.stored.size && s.listed.length > s.stored.size ? s.mb * s.listed.length / s.stored.size : s.seconds * MB_PER_SECOND;
    return Math.max(s.mb, est);
  }

  // Whether the disk takes what the unfinished builds (a new one included) will still grow and keeps freeFloorGb free,
  // evicting finished sessions for it if needed (see the top). Logged when it doesn't.
  #room() {
    if (!(this.freeFloorGb > 0)) return true;
    const growth = () => [...this.byToken.values()].reduce((n, s) => n + Math.max(0, this.#expectedMb(s) - s.mb), 0);
    const fits = () => this.freeMb() - growth() >= this.freeFloorGb * 1000;
    if (fits() || this.#evictFor(fits)) return true;
    this.log({ event: 'home_no_room', freeMb: Math.round(this.freeMb()), growthMb: Math.round(growth()), floorGb: this.freeFloorGb });
    return false;
  }

  // Finished sessions nobody is playing out, oldest first, until ok() → true; false if they run out first.
  #evictFor(ok) {
    const now = this.now();
    const done = [...this.byToken.values()].filter((s) => (s.ended || s.state === 'failed') && !(s.lastGetMs > 0 && now - s.lastGetMs < PLAYING_MS))
      .sort((a, b) => (a.lastPutMs || a.startedMs) - (b.lastPutMs || b.startedMs));
    while (!ok()) {
      const s = done.shift();
      if (!s) return false;
      this.log({ event: 'home_evict', id: s.id, quality: s.quality, why: 'disk', mb: Math.round(s.mb) });
      this.#drop(s);
    }
    return true;
  }

  // Old sessions out, then the oldest finished ones while the sessions take (or will take) more than maxGb; one
  // building or being played stays.
  sweep() {
    const now = this.now();
    const playing = (s) => this.#playing(s, now);
    const evict = (s, why) => { this.log({ event: 'home_evict', id: s.id, quality: s.quality, why, mb: Math.round(s.mb) }); this.#drop(s); };
    for (const s of [...this.byToken.values()]) {
      const last = s.lastPutMs || s.endedMs || s.startedMs;
      if (now - last > this.keepHours * 3600_000 && !playing(s)) evict(s, 'age');
      // Set aside by start() for a newer session of its video (M1): gone once nobody plays it.
      else if (this.sessions.get(`${s.id}@${s.quality}`) !== s && !playing(s)) evict(s, 'replaced');
    }
    const done = [...this.byToken.values()].filter((s) => (s.ended || s.state === 'failed') && !playing(s))
      .sort((a, b) => (a.lastPutMs || a.startedMs) - (b.lastPutMs || b.startedMs));
    let total = [...this.byToken.values()].reduce((n, s) => n + this.#expectedMb(s), 0);
    while (total > this.maxGb * 1000 && done.length) { const s = done.shift(); total -= s.mb; evict(s, 'size'); }
    // Builds and plays alone can take more; the disk alerts (tools/grafana.mjs) catch it if that ever fills /.
    if (total > this.maxGb * 1000) this.log({ event: 'home_over_cap', storedMb: Math.round(this.#storedMb()), expectedMb: Math.round(total), maxGb: this.maxGb });
  }

  state() {
    const all = [...this.byToken.values()];
    const d = this.#today();
    const { active, max } = this.load();
    const l = this.limits(); // those in force, so what compares today with the cap (Grafana's alerts) is right in an outage too
    return { enabled: this.enabled, workers: this.relay?.capable?.('media') ?? [], streams: { active, max },
      today: { builds: d.builds, mb: Math.round(d.mb), cacheHits: d.cacheHits ?? 0, cacheMb: Math.round(d.cacheMb ?? 0) },
      cap: { builds: l.dailyBuilds, mb: l.dailyMb, storedGb: this.maxGb },
      hour: (() => { const h = this.#hour(); return { builds: h.builds, mb: Math.round(h.mb), capBuilds: l.hourBuilds, capMb: l.hourMb }; })(),
      limit: this.enabled ? this.limit() : null, startGapS: Math.round(l.startGapMs / 1000), looserPercent: this.looserPercent() || 0, idleS: this.idleMs / 1000, av1GapS: this.av1GapMs / 1000, hammering: this.enabled ? this.hammering() : null, hourMbExemptS: this.hourMbExemptSeconds, itemMaxMb: this.itemMaxMb,
      building: all.filter((s) => s.state === 'building').length, ready: all.filter((s) => s.state === 'ready' && !s.ended).length,
      // A session ended as done and then failed (an old worker's late failure mark) counts once, as failed (verifier L6).
      ended: all.filter((s) => s.ended && s.state !== 'failed').length, failed: all.filter((s) => s.state === 'failed').length,
      storedMb: Math.round(this.#storedMb()),
      expectedMb: Math.round([...this.byToken.values()].reduce((n, s) => n + this.#expectedMb(s), 0)) };
  }
}
