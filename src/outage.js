// Whether Tunelio is down (Everything-is-OK#1165, owner 2026-12-22: "Can we serve as much as we can from home when
// tunelio is down? Probe until it's back?"). One state, read by src/server.js (tunelioSlow: new plays go home at once),
// src/probe.js (a small build every 2 minutes until it is back), the Discord alert and src/home.js's limits. On
// 2026-12-22 /create timed out on and off for hours: after each 2-minute TUNELIO_SUSPECT_SECONDS the next visitor waited
// out another 6 s timeout, and two plays got youtube.com's 360p.
//
// Fed where /create is awaited: Playback.made() (every visitor /create: builds, warms, the plan's size reads) and the
// speed probe. Not by caption transcripts (another call: a slow one says nothing about /create; their timeouts keep the
// 2 minutes of tunelio.timedOutAt) nor by test slot refills.
//
// Down: two /create failures in a row (a timeout, a network error or a 5xx) on two DIFFERENT videos: one play can make
// two /create calls for its video, and one bad video is no outage. The first failure already starts the probe
// (onSuspect), on another video, so a small room that keeps asking for one video finds out too. An answered /create
// ends the streak. Neutral, neither a failure nor an answer: any 4xx (a refusal of the video, 401/402, 429) and an
// age-restricted refusal under any status.
//
// Back up: two different videos in a row whose file gave its first byte, a probe's or a visitor's. Not /create alone: on
// 2026-12-22 06:12Z it answered and the file then ended in a 524. Such a 524 doesn't set down either: large and HLS files
// do that on ordinary days, and the play goes home by build_failed.
//
// Memory only: a restart forgets it, and the next two failures set it again.
import { RESTRICTED } from './refusal.js';

export function createFailure(err) {
  if (RESTRICTED.test(`${err?.code ?? ''} ${err?.message ?? ''}`)) return false;
  return err?.status >= 500 || (err?.status === 0 && (err.code === 'timeout' || err.code === 'network'));
}

export class TunelioOutage {
  constructor({ alert = () => {}, log = () => {}, now = () => Date.now(), onSuspect = () => {} } = {}) {
    Object.assign(this, { alert, log, now, onSuspect });
    this.since = 0; // when it went down, 0 while up
    this.fails = 0; // failures in a row while up (0 or 1)
    this.failedId = null; // the last failure's video; memory only, never logged from here
    this.oks = 0; // files in a row while down (0 or 1)
    this.okId = null;
  }

  get down() { return this.since > 0; }
  get suspect() { return this.down || this.fails > 0; }

  // A /create of video `id` threw `err`.
  failed(id, err) {
    if (!createFailure(err)) return;
    this.oks = 0;
    this.okId = null;
    if (!this.down && !(this.fails && id === this.failedId)) {
      this.fails++;
      this.failedId = id;
      if (this.fails >= 2) {
        this.since = this.now();
        this.log({ event: 'tunelio_down', status: err.status, code: err.code });
        this.alert('tunelio_down', `Tunelio is failing (${err.status || err.code}): new plays go to the home relay while it has room, the rest to YouTube at 360p.`);
      }
    }
    this.onSuspect();
  }

  // A /create was answered.
  answered() { if (!this.down) this.fails = 0; }

  // A build of video `id` gave the first byte of its file.
  worked(id) {
    if (!this.down || (this.oks && id === this.okId)) return;
    this.oks++;
    this.okId = id;
    if (this.oks < 2) return;
    this.log({ event: 'tunelio_up', minutes: Math.round((this.now() - this.since) / 60_000) });
    Object.assign(this, { since: 0, fails: 0, failedId: null, oks: 0, okId: null });
    this.alert.resolve?.('tunelio_down', 'Tunelio works again: new plays use it as before.');
  }

  // A probe's /create was answered but its file never came: no success, and the next one starts over.
  noFile() { this.oks = 0; this.okId = null; }

  state() { return { down: this.down, downSince: this.down ? new Date(this.since).toISOString() : null, failures: this.fails }; }
}
