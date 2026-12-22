# japharsworld-yt

YouTube search and captions for the VRChat world **Everything is OK**, served from `https://yt.japharsworld.com`.

VRChat worlds can't build URLs at runtime: Udon can only load URLs baked into the world or typed into a URL field.
This service works within that rule:

- **The search box is the URL.** The world pre-fills `https://yt.japharsworld.com/v1/<shard>/s?l=<lang>&q=<prompt> →`
  and the visitor types after the arrow. Everything up to the last arrow is ignored. `q` must be the last parameter:
  the service reads it as the raw rest of the address, so a pasted link's own `&` and `+` stay in it.
- **Tickets.** The world bakes `https://yt.japharsworld.com/v1/<shard>/<n>` for every shard and `n < POOL`.
  A search binds the next free tickets to its videos, its thumbnail sheet and its next page, and answers with
  ticket numbers. Loading a video ticket is a 302 to the video. A Tunelio or youtube.com video never passes through
  this server; a home relay play does (*Home relay playback* below): the home worker uploads its segments here and
  players fetch them from this server.
- **HD playback (Tunelio).** With `TUNELIO_API_KEY` set, an ordinary video's ticket redirects to a
  [Tunelio](https://tunelio.dev) tunnel link (720p/1080p): a progressive mp4 (full seeking) up to
  `TUNELIO_PROGRESSIVE_MAX_MINUTES` (720) and `TUNELIO_PROGRESSIVE_MAX_MB` (6000), Tunelio's HLS playlist for longer
  or larger videos (and when the mp4 build is refused). Since Tunelio's fix of 2026-10-25 a progressive file streams
  before its build ends, while an HLS playlist still waits for the whole build and is lost at ~125 s, so long videos stay
  progressive; a progressive 503 (~115 s, the build carries on) is asked again on the same link, at no cost. Tunelio builds a file on its first request at about 60 MB/s, so a
  1080p file above `TUNELIO_MAX_MB` is made again at `TUNELIO_LOWER_QUALITY` (10 more credits, half the wait).
  One link per video is cached until 20 minutes before it expires (about 6 h), so a room, its late joiners and
  replays share one paid call (10 credits).
- **Start-up latency** (`claude/play-latency.md`). VRChat resolves every URL with its own yt-dlp (20 s socket
  timeout) before AVPro opens it, so a video ticket answers each client differently, by `User-Agent`: the world's
  string downloader (`UnityPlayer/…`) gets JSON build status and starts the build (the tablet *warms* a video a
  second after it is selected); VRChat's resolver (a Chrome-like UA) is held at most `TICKET_RESOLVER_HOLD_SECONDS`
  and then, if the build is still running, answered with a plain page so VRChat hands the URL to AVPro at once;
  the player (anything else) is held until the link is ready, up to `TICKET_PLAYER_HOLD_SECONDS`, then sent to
  youtube.com. `tools/bench-play.mjs` measures all of it. Live streams always go to `youtube.com` (VRChat gets 1080p for live
  itself), and so does everything when Tunelio fails, is out of credits (paused for 10 minutes) or has no key:
  360p, but it plays. Alerts (out of credits, failing, running low) go to `ALERT_WEBHOOK`.
- **Shards.** Each instance picks a shard at random (synced), so instances rarely share tickets.
- **Pinning.** A video ticket that has been played is pinned for `PIN_HOURS` and skipped when tickets are
  handed out, so late joiners loading the synced ticket get the same video.
- **Captions.** `GET /v1/<shard>/cc/<lang>` returns captions for the video the asking visitor's own video player asked
  for last in that shard, while it is still being prepared too (Everything-is-OK#996: the world asks as soon as its
  player starts loading, and a play can be held for up to 90 s), or, when that visitor's player has asked nothing (or
  the ticket now holds another video), for the video last played in that shard (a play counts when its answer goes out
  to the player; a held play whose player left first, as when the room picked another video, is not counted and logs
  `play_gone` instead of `play`, Everything-is-OK#1029); in the visitor's language, plus
  `tracks`: every caption track the video has (uploader tracks first, then auto captions), named in `<lang>`.
  `GET /v1/<shard>/cc/<i>` returns track *i* of that list (the tablet's picker). `lang` is a VRChat client language
  or `native`. The response carries the ticket `t` so the world can check it matches what's on the screen.
  Captions come from the first source in a chain that answers (`src/captionchain.js`): a relay worker's yt-dlp on a
  residential connection (free, and YouTube's json3 carries the start of every word in auto-generated tracks),
  yt-dlp on this server when `CAPTION_LOCAL_YTDLP=on` (or
  without a Tunelio key), then Tunelio's `/transcript` (6 credits per track, segment timing only). Every answer
  has the same shape: `lines` (cue timing, as before) and `chunks` (readable lines of about 42 characters, broken
  at sentences, clauses and pauses, each with the time and position of every word; `src/blocks.js`), plus
  `words: "real" | "estimated"` and `via`. With `CAPTION_REAL_WORDS_ONLY=on` only `"real"` tracks carry word positions:
  an `"estimated"` track (uploader tracks, Tunelio, one-segment-per-sentence auto tracks) sends empty offsets, so the
  world shows no spoken-word highlight. Off (the default), estimated tracks carry word times spread by character count. Results are cached 7 days per video and track, except an empty list:
  YouTube sometimes answers with no captions for a video that has them, so the relay worker asks once more at once
  from the `mweb,web` clients (a retry that breaks on its own keeps the first empty answer), a first empty list stands for 3 minutes and is then looked up once more on the next
  request, and a second is kept only `CAPTION_EMPTY_MINUTES` (30). The worker keeps yt-dlp's warnings
  (`captions_list` in its log; `warnings`, a count, on the server's `captions_via`). The CC list waits for the
  play's warm-up lookup instead of making its own. The picker's track
  numbers mean the same thing whichever source learned the list. YouTube's machine translations are not offered,
  tracks in scripts the world cannot draw (`CAPTION_SCRIPTS`) are left out, and Tunelio's silent English
  substitute for a missing language is detected and answered as unavailable. The free sources are warmed when a
  video is played; Tunelio is asked only when someone turns captions on.

## API

| Path | Returns |
|---|---|
| `GET /v1/<shard>/s?l=<lang>&q=<…> → <query>` | JSON: `results[]` (`t`, `id`, `title`, `channel`, `length`, `seconds`, `views`, `age`, `live`, `cc`, `desc` = up to 240 characters of the description), `sheet`, `sheetCols`, `sheetRows`, `cellW`, `cellH`, `next` (`-1` = none). Videos over `VIDEO_MAX_HOURS` aren't listed, so a page can hold fewer rows than asked (a page with none left carries on to the next, up to 3 fetches; off at `VIDEO_MAX_HOURS=0`; live and unknown lengths stay; a pasted link keeps its row and answers `too_long`; Everything-is-OK#455) |
| `GET /s/<shard><letter>?q=<query>` | the same search, in a shorter address for Quest (see *Compact search address* below). The query may still carry a `<prompt> → ` before it. From a video player with a YouTube link: that video's ticket answer (see *A YouTube link played straight from the search address*) |
| `GET /v1/<shard>/<n>` | video: 302 to a Tunelio link or YouTube (from a `UnityPlayer` UA: JSON `t`, `state` = `building`/`ready`/`failed`/`live`/`youtube`, `format`, `quality`, `mb`, `elapsed`, `eta`, `progress`, on a home session `growing` (true while the playlist listed so far has no end marker; a hint about the next player to open it, not exact: the settle hold can still hand that player the end marker, and a Quest already playing probably stays on an infinite duration after it turns false (inferred, not yet seen in a client); Everything-is-OK#393), and the video's `title`, `channel`, `desc`, `seconds` as stored when the results were published, `""` and `0` for older tickets, `seconds` also `0` when the length isn't known; Everything-is-OK#114) · sheet: JPEG, cell *i* = result *i*, row-major · page: JSON like a search |
| `GET /v1/<shard>/q` · `/v1/<shard>/q/<720|1080|auto>` | JSON `quality` (the room's playback quality for search videos), `pick` (`720p`/`1080p`/`auto`), `default`, `options`; the second form picks it (kept `QUALITY_HOURS`, 12; `auto` clears it: with playback plans on, 1080p when Tunelio is fast, else 720p). The tablet's ticket status carries it as `room` |
| `GET /v1/<shard>/r/<who>/<kind>` | A video report from the world (world #353): `who` is `visitor` or `tester`, `kind` one of `frozen` `stutter` `sync` `sound` `load` `quality` (the Tester tab's problem buttons), `resync` (a Resync press) or `autoresync` (the world's stall watchdog reloaded). Answers `200 {"ok":true}` at once and does nothing else; anything off those lists is `404 not_found`. Logged as `video_report` with the device class and what the service knows about the shard's play (last ticket, route and why, plan, quality, rung, also after a youtube.com fallback, which has no pin; `/ops/events?event=video_report`) and counted as `video_report` `<who>:<kind>` (at most once per shard, who and kind per 10 s), exported as `eiok_video_report_total{who,kind}`. Grafana's `eiok-tester-report` fires on the six problem kinds only |
| `GET /v1/ch/<key>` | a Channels slot by its `channels.json` key: `302` to `https://www.youtube.com/watch?v=<id>`, the slot's current video in the link monitor's DB (`slots.current_video`, so swaps apply; on a host with no monitor, such as staging, the answer of `CHANNELS_UPSTREAM`'s `/v1/ch/<key>` asked server-side (2 s, cached 5 min per slot; world #519), else its baked link in `monitor/channels.json`, hidden where `monitor/overrides.json` hides it; every slot refused when that overrides file is missing, is not strict JSON (`NaN` or `Infinity` included, which slotmon's own reader accepts) or has not slotmon's shape (`slots` null, a list or a string), and a slot whose entry is not an object; slotmon itself reads a missing file as no edits, so this rule is stricter on purpose), `no-store`. For Quest, where VRChat resolves watch links but not the PC's `playlist?list=` links (#145). `404 unknown_channel`; `503 channel_unavailable` for a spare without a video, a removed slot, or a slot the published list hides (the monitor's hide: down or flash fail; the owner's: `overrides.json` hidden, retired slots too; Everything-is-OK#776), and when the monitor's status can't be read (fail closed: logged as `channel_refused` `status_unreadable`, one line a minute), or, with no `CHANNELS_UPSTREAM` set (production), when its database file is missing or not readable (`status_missing`, one line a minute; a hide is logged as `hidden_by_monitor` / `hidden_by_owner`, without the key) |
| `GET /hls/<token>.m3u8` · `/hls/<token>/<360p|720p|1080p>.m3u8` | adaptive playlists a played ticket redirects to when its plan is adaptive (`ADAPTIVE_HLS`, src/adaptive.js); the tablet's ticket status then carries `plan` (`lower`/`direct`/`adaptive`/`start`: adaptive from a 360p first rung, `ADAPTIVE_START`), and for `adaptive`/`start` also `rung` (the highest build the session's players were actually given: `360p`/`720p`/`1080p`, `null` before any; a fallback counts as what it is) and `top` (`pending`/`served`/`failed`), because AVPro reports the top variant's size from the start. A rung still building is held up to `ADAPTIVE_HOLD_SECONDS` (1; 8 stalled AVPro's picture every 8 s, 2026-10-23), then 404 |
| `GET /v1/<shard>/cc/<lang>` | JSON: `t`, `id`, `available`, `source` (`manual`/`auto`/`translated`), `lines` = `[[start, dur, text], …]`, `tracks` = `[{i, code, name, auto}]`, `track` (index shown, `-1` = none), `reason` when unavailable |
| `GET /v1/<shard>/cc/<i>?l=<lang>` | the same for track *i* |
| `GET /v1/<shard>/cc?l=<lang>` | the track list alone (`t`, `id`, `available`, `tracks`, `track: -1`), named in `<lang>`, from the free sources only: it never spends Tunelio credits. The tablet's caption popover opens onto it. `reason: list_unavailable` when no free source is up |
| `GET /healthz` | `{"ok": true, "tunelio": bool, "credits": n, "workers": n, "lastSearchVia": "worker"/"local"/"api", "apiUnitsToday": n}` (credits as last reported by Tunelio) |

Errors are JSON `{ "error": code, "message": … }` with codes `empty_query`, `rate_limited`, `youtube_failed`,
`unknown_ticket`, `expired`, `bad_shard`, `bad_quality`, `nothing_playing`, `captions_failed`, `restricted` (an
age-restricted video: no source can play it, so a player gets `403` at once and the tablet's ticket status
`state: "failed"`, `error: "restricted"`; world #305), `too_long` (over `VIDEO_MAX_HOURS`, live streams exempt: on every platform a player gets `403` at once and the ticket's
status `state: "failed"`, `reason: "too_long"`, `error: "too_long"`, with no Tunelio or home spend. Under it, Tunelio refused
the video for length or size and home took no build: the same for a `.m3u8` ticket or Android player, while a PC keeps the
youtube.com link, status `state: "youtube"`, `reason: "too_long"`; world #420); the world shows its own
localized text per code.

### A `.m3u8` ticket (Quest) and the mp4 (Everything-is-OK#584)

A Quest's video player (VizVid) plays a `.m3u8` ticket with two players in turn: AVPro (ExoPlayer) twice, then Unity's
own Android player (User-Agent `stagefright`), then alternating, six loads in all. AVPro goes by the extension and plays
only HLS (an mp4 behind the ticket fails in ~2 s); Unity's player plays only files (an HLS playlist fails, the mp4 plays).
Tunelio's HLS build answers only once the whole file is built and is cut off at ~125 s, while its mp4 streams within
~20 s. With `QUEST_MP4` on (the default), for a `.m3u8` ticket:
- Unity's player always gets the mp4 (the ticket's quality, at most 720p: a 1080p file may be AV1), never home's HLS
  (`adaptive`/`quest_mp4`).
- A video of `QUEST_MP4_MIN_MINUTES` (60) or longer, or whose file at that quality is known to be `QUEST_MP4_MIN_MB`
  (1000) or more, or whose HLS build failed and isn't due for a retry: AVPro and VRChat's resolver get "not a video" at
  once (`adaptive`/`quest_skip`, `play_defer` with `quest: "skip"`), and the mp4 starts, so VizVid gets to Unity's player in
  ~13 s instead of being held up to 90 s. A ready HLS build still goes to AVPro. The tablet's status reports the mp4
  (`format: "progressive"`, `plan: "quest_mp4"`).
- After AVPro's HLS build fails (or is refused for size: AVPro then gets "not a video", not `too_long`), the mp4 starts
  for Unity's player. Once both formats have failed (a failed probe or a size refusal, neither due for a retry; an mp4
  that turned HLS counts as failed), every player and the tablet get `too_long`'s answer (`quest_no_source` in the log;
  the world shows "can't be played here" and stops only that client) instead of youtube.com, which neither Quest player
  opens. A failed `/create` (an outage, or Tunelio's 404 for a video it can't fetch) keeps the old answer, and ends
  AVPro's "not a video" while it stands.

`QUEST_MP4=off`: as before (HLS for every player of a `.m3u8` ticket).

### A YouTube link played straight from the search address (world #136)

The tablet's YouTube field can hand its own search address (`/v1/<shard>/s?l=…&q=<prompt> → <link>`, or the compact
`/s/<shard><letter>?q=<link>`) to the video player. When the request comes from a video player or VRChat's resolver
(not a `UnityPlayer` string load) and the query is a link on YouTube's own hosts (`youtube.com`, `www.`/`m.`/`music.`,
`youtu.be`: `/watch?v=`, `/shorts/`, `/live/`, `/embed/`), the answer is that video's ticket answer, exactly as if
`/v1/<shard>/<n>` had been played: 302 to the Tunelio link, a home stream or youtube.com, a live stream's watch link.
The `.m3u8` forms, `/v1/<shard>/s.m3u8?…` and `/s/<shard><letter>.m3u8?…`, answer as a `.m3u8` ticket (Quest). Any
other host, a link with a user or port, or plain text gets the search JSON and never a redirect. The player, the
resolver and the tablet's string load of the same address share one ticket for 30 min after its last use (and its
`TICKET_PIN`): the tablet's search answer has `pasted: true` and `results[0].t` is the ticket the player plays, so the
tablet follows it with `/v1/<shard>/<t>` (title, channel, description, build status) and `/v1/<shard>/cc…` like any
played ticket. A linked video the search doesn't list (unlisted) is looked up once in the YouTube Data
API (`videos.list`, 1 unit; logged as `pasted_lookup`), so its length still counts for the home relay's long-video rule and
the pin window; with no API key or a failed lookup it plays with an unknown length, as before.

Changing `SHARDS` or `POOL` changes the baked URLs: the world must be re-uploaded with regenerated URLs.

### Compact search address

On Quest, VRChat's Enter URL line shows only about the first 55 characters and never scrolls. The `/v1` search prefix
`https://yt.japharsworld.com/v1/0/s?l=en&q=` takes 42 of them, so visitors can't see what they type
(Everything-is-OK#143). `GET /s/<shard><letter>?q=<query>` is the same search, with the same results, tickets, next
page, metrics and logs, at 35 characters, which saves 7 to 10. `<shard>` is one digit (`0`–`7` with `SHARDS` 8). The
`<letter>` names the VRChat client language; without one, the language is `en`. The Link field uses the same address;
a pasted YouTube link is played as on `/v1`.

| Letter | Language | Letter | Language | Letter | Language | Letter | Language |
|---|---|---|---|---|---|---|---|
| `e` | en | `d` | de | `b` | pt-BR (Brasil) | `v` | he (ivrit) |
| `f` | fr | `j` | ja | `c` | zh-CN (China) | `t` | tok |
| `s` | es | `p` | pl | `h` | zh-HK (Hong Kong) | `u` | uk |
| `i` | it | `r` | ru | `k` | ko | `a` | th (thai) |

The letters are baked into the uploaded world: never change or reuse one, only add new ones (`SHORT_LANGS` in
`src/query.js`; a test pins the table). The routes don't depend on the host name, so a shorter domain can serve the same
addresses. Add it to the Caddy site's address line (`yt.japharsworld.com, <short domain> { … }` in
`/etc/caddy/sites/japharsworld-yt.caddy`) and reload Caddy, which gets its certificate.

**eiok.cc** (owner, 2026-10-25) is that short domain, for the world's Quest search box:
`https://eiok.cc/s/<shard><letter>?q=` is 23 characters. It serves the whole service, the same as
yt.japharsworld.com; the ops, stats and relay routes stay behind their tokens.
- Its DNS is an A record to the Linode, DNS only (not proxied through Cloudflare), like yt.japharsworld.com.
- The owner renews it, with auto-renew several years ahead: the public world bakes the address, so losing the domain
  breaks Quest search until a re-upload.
- Every other URL (tickets, captions, playback, the relay workers' `RELAY_URL`) stays on yt.japharsworld.com.

## Status / kill switch

`docs/status.json` is published on GitHub Pages
(`https://cheffromspace.github.io/japharsworld-yt/status.json`), a trusted domain every visitor can read
even without "Allow Untrusted URLs". Set `"search": false` and a `message` to hide search in the world
during an outage.

## Search relay

YouTube answers many InnerTube searches from the Linode (a datacenter IP) with `403`. Each search therefore tries, in order:

1. **A relay worker at home** (the owner's Optiplex, residential IP): `relay/worker.js`, waited for up to `RELAY_WAIT_MS` (8 s).
2. **The Linode itself**, as before, retrying once with a fresh InnerTube session after a 403.
3. **The YouTube Data API**, only when `YOUTUBE_API_KEY` is set: `search.list` + one `videos.list`, 101 of 10,000 quota
   units a day (resets at midnight Pacific), mapped to the same result fields.
4. Otherwise `502 youtube_failed`, as before.

**Nothing at home accepts connections.** The worker only makes outbound HTTPS requests to this server. It holds 3 long
polls open on `GET /relay/next?worker=<name>&version=<sha>` (answered `204` after 25 s, or `200 {"job": …}`), runs the
job and posts `{id, ok, page: {videos, cont}, error}` to `POST /relay/done`; a failed job adds `refusal`, the class of
YouTube's refusal only (`bot`, `rate`, `forbidden`, `potoken`, `other`; src/refusal.js), which the server counts as
`yt_refusal`. Both routes need
`Authorization: Bearer $RELAY_TOKEN` (`401` otherwise); without `RELAY_TOKEN` the relay is off. Jobs are
`{id, kind: "search", query, limit}` and `{id, kind: "more", cont}`. A worker counts as online when it polled in the
last 30 s. "More results" for a worker's page goes to the same worker, which keeps continuations for 30 minutes
(at most 2000); if that worker is gone, the ticket answers `410 expired`.

Every search logs `{"event": "search", "via": "worker"|"local"|"api", "ms": …}`; each failed step logs `youtube_error`
with its `via`. Alerts (`ALERT_WEBHOOK`): no search worker for 10 minutes and search fell back to the Data API (each at
most hourly), Data API quota above 80 % (daily).

Worker setup on the Optiplex (Debian/Ubuntu, as root; safe to re-run; the token is the one in `/etc/japharsworld-yt.env`):

```sh
curl -fsSL https://raw.githubusercontent.com/Cheffromspace/japharsworld-yt/main/deploy/relay-setup.sh | sudo RELAY_TOKEN=... bash
```

It runs `japharsworld-yt-relay.service` as user `jytrelay` from `/opt/japharsworld-yt-relay` (settings in
`/etc/japharsworld-yt-relay.env`: `RELAY_URL`, `RELAY_TOKEN`, `WORKER_NAME`), and `japharsworld-yt-relay-update.timer`
pulls `main` every 5 minutes and restarts the worker when `relay/`, `src/` or the packages changed. Logs:
`journalctl -u japharsworld-yt-relay -f`. Commits that only touch `relay/` don't restart the Linode service.

### Home relay cookies

YouTube can bot-wall the home IP too (first seen 2026-11-06). The production worker can then retry with a **throwaway**
Google account's cookies (Everything-is-OK#575; never the owner's main account, `docs/service/youtube-risk.md` §2 in
the world repo). They live only on the Optiplex, in `/var/lib/japharsworld-yt-relay/cookies.txt` (the unit's
`StateDirectory`; `YT_COOKIES` overrides), mode 600, owned by `jytrelay`. Staging's worker has no state dir, so no
cookies. It runs as the same user, so before the first install the owner adds a drop-in that hides the folder from it:
`sudo mkdir -p /etc/systemd/system/japharsworld-yt-relay-staging.service.d && printf '[Service]
InaccessiblePaths=-/var/lib/japharsworld-yt-relay
' | sudo tee /etc/systemd/system/japharsworld-yt-relay-staging.service.d/no-cookies.conf && sudo systemctl daemon-reload && sudo systemctl restart japharsworld-yt-relay-staging`.

- **When they're used:** yt-dlp (captions and home media) always runs without them first. Only a `bot` or `potoken`
  refusal is retried once with `--cookies`, on a private copy (yt-dlp rewrites its cookie file, so the installed one
  only changes by an install; `relay/cookies.js`). If that retry is bot-walled too, `cookies.txt.dead` marks them dead
  (it survives restarts) and they aren't used again until a new file is installed. Cookie lines yt-dlp echoes are
  scrubbed, and the file's values masked, in what the worker logs or sends. A PO-token wall on the retry doesn't mark
  them dead (fresh cookies don't fix that), and an install while a retry runs is never marked by it.
- **What the server sees:** each poll carries `cookies=none|ok|dead`, a state word only (`/ops/state` → `cookies`).
  Discord (`ALERT_WEBHOOK`, one message per `COOKIE_NUDGE_HOURS`, 12; 0 = never) asks for a sign-in when working cookies
  stop working, or when the home relay is bot-walled with none, and gives the all-clear once they work
  (`src/cookiewatch.js`).
- **Known gap:** staging's worker runs as the same uid, so code on the staging branch could still read the production
  worker's private copy during a retry through `/proc`. A separate staging user would close it.
- **Signing in** (the owner, on their Windows PC, which is on the same home IP; Firefox because its cookie store is a
  plain SQLite file, the yt-dlp wiki's sign-in-then-close method):
  1. In `cmd`, start Firefox with a new, empty profile folder:
     `mkdir "%USERPROFILE%\jyt-signin"` then
     `"C:\Program Files\Mozilla Firefox\firefox.exe" -no-remote -profile "%USERPROFILE%\jyt-signin" https://www.youtube.com/`
  2. Sign in with the throwaway account. Then open `https://www.youtube.com/robots.txt` in the same tab and close that
     Firefox window (all of its windows), so it writes its cookies and stops.
  3. Copy and install them. The script runs as `jytrelay` (never root), reads the copy from stdin, keeps only the
     YouTube/Google cookies, refuses a profile that isn't signed in, writes `cookies.txt` mode 600 (ending any dead
     mark) and prints only a count; no worker restart. The `rm` deletes the copy:
     `scp "%USERPROFILE%\jyt-signin\cookies.sqlite" jonflatt@192.168.1.4:jyt-cookies.sqlite`
     `ssh -t jonflatt@192.168.1.4 "sudo -u jytrelay node /opt/japharsworld-yt-relay/relay/cookies-install.js - < jyt-cookies.sqlite; rm -f jyt-cookies.sqlite"`
  4. Delete the profile and never open it again: `rmdir /s /q "%USERPROFILE%\jyt-signin"`. Using it again lets Google
     rotate the session, and the installed cookies die early.
  5. Check: `ssh -t jonflatt@192.168.1.4 "sudo ls -l /var/lib/japharsworld-yt-relay/cookies.txt"` shows `-rw-------` and
     `jytrelay`, and within a minute `node tools/ops.mjs state` shows `"cookies": {"optiplex": "ok"}`.

## Home relay playback

A relay worker with ffmpeg (`relay/media.js`) can also serve videos from the home connection (owner, 2026-10-23:
Tunelio first while the credits allow, home for longer videos, with a daily cap). Off unless `HOME_RELAY=on`.

**When a play goes home** (`src/server.js` `homeWhy`), for PC players, and for `.m3u8` tickets (the world's Android
build, which opens HLS) when `HOME_ANDROID=on`; never for an Android player on a plain ticket (it can't open HLS behind
one, f331bcc) and never for live streams:
1. a home session for the video is already there (late joiners, replays, a tablet warm),
2. Tunelio is off or paused (no key, out of credits),
3. the video is `HOME_LONG_MINUTES` (30) or longer: Tunelio's build time grows with the file and fails at ~115 s,
   while home starts in seconds whatever the length,
4. today's Tunelio spend is past the credit pacer's allowance (`src/adaptive.js` `Pacer`),
5. Tunelio's build failed (before youtube.com's 360p), or a Tunelio call timed out in the last
   `TUNELIO_SUSPECT_SECONDS` (120; `tunelio_slow`): `/create` normally answers in under 2 s and gives up after
   `TUNELIO_CREATE_TIMEOUT_SECONDS` (6), and when it doesn't answer it rarely does on the next try either
   (2026-10-23: two 12 s timeouts in a row, 48 s from pick to picture); or Tunelio is down (also `tunelio_slow`, below),
6. on a `.m3u8` ticket with `HOME_ANDROID=on`: Tunelio's HLS build is AV1 (read from its init segment), which the
   Quest 2 can't decode; home is always H.264 + AAC. Counted as `adaptive`/`android_av1` whether or not the flag is on.
   A higher rung of an adaptive master that turns out AV1 is answered, for a Quest player, with the best H.264 rung
   below it (`android_av1_rung`), so the play tops out lower instead of failing at the step up. When home doesn't take
   the AV1 play (hammering YouTube, below; a day or hour cap; every stream taken; `HOME_ANDROID=off`), the Quest player
   gets the best rung below it that isn't AV1 (Everything-is-OK#764: a Quest handed the AV1 build sits on a spinner and
   never asks again). For time to first frame (the owner's priority, 2026-11-14; credits aren't a concern) the rungs,
   720p then `QUEST_AV1_QUALITIES` (480p, 360p), all start building as HLS the moment the read says AV1, before any home
   wait, and each is answered within the player's hold: the highest ready one that isn't AV1 once the rungs above it
   have settled, or the best ready one `QUEST_AV1_GRACE_SECONDS` (5) after the first good one. Each rung's codec read
   is capped at `QUEST_AV1_HLS_READ_SECONDS` (4) and the hold; one that times out or fails plays unread and unpinned (the
   next ask reads again). None: the AV1 build as before, pinned only when every rung has settled; one still building at
   the hold's end leaves it unpinned, so the retry gets the rung. Logged `quest_av1` with `hls: true`, `to`
   (lower, building, none) and `declined`: why home didn't take the play (`hammering`, `cap_day`, `cap_hour`, `slots`,
   `size`, `hour_mb`, `no_room`, `allowance`, `home_mb`, `cap`, `home_ready`, `home_failed`, `home_off`). When home
   does take the play the rung builds were started anyway: up to 3 paid builds nobody waits on,
   And on a plain ticket for a PC player (`PC_AV1=on`, the default; Everything-is-OK#741): Tunelio's mp4 build is AV1, read
   from 64 KB of the file's head (the `stsd` sample entry). The resolver is sent on and AVPro reuses the home session.
   When home can't take it: the 720p rung, or youtube.com when that is AV1 as well. Counted as `adaptive`/`pc_av1`.
   The resolver is sent on even then (the owner's pick, 2026-11-13, #764: a Quest's resolver looks the same, and its
   player keeps the 480p rung), so such a PC pays one AVPro error round: its player opens the ticket, gets the
   youtube.com 302, which AVPro can't play ("Loading failed"), and only the retry's resolver gets youtube.com (through
   the mirror below) and plays it, about 16 s later (staging 2026-11-13 23:29Z).
   A Quest's player on a plain ticket (a pasted link, the long rows of Everything-is-OK#590) has its 720p mp4
   read the same way (`QUEST_AV1=on`, the default; Everything-is-OK#749), but home is no use to it (HLS behind a plain
   ticket, see above) and neither is youtube.com: an AV1 build gets the first of `QUEST_AV1_QUALITIES` (480p, then 360p)
   whose mp4 isn't AV1, each read as well, else "can't be played here" (too_long's answer, not pinned; the resolver is sent
   on; the ticket's `.m3u8` status, which the Quest's tablet asks, says `too_long` too for the pin's window). The world
   then stops only the Quest when someone else picked the video, and skips it for the room on the Quest's own pick, as it
   does for too_long and restricted (world #420). Each Quest plain-ticket build's first play waits on that read, up to
   3 s, once per build (cached); an AV1 video's first play can read three builds (720p, 480p, 360p): for the Quest's
   player up to 10 s each, so up to ~30 s of reads plus the lower rungs' builds, which the reads don't count against the
   90 s hold. The Quest player's reads may take `QUEST_AV1_READ_SECONDS` (10; resolvers 3 s; 0 counts as 10): a cold
   720p read took over 3 s on staging (2026-11-13). A read that fails or times out (Quest or PC) leaves the answer as
   before but not pinned, so the next ask reads again. Counted as `adaptive`/`quest_av1`.
   **The resolver on a plain ticket** can't be told apart: a Quest's sends the same Windows Chrome UA as a PC's (staging
   2026-11-13). So there it never starts a new home session: where home would answer and could start (the same limits
   `startHome` checks), it is sent on (`play_defer` reason `player`) and the player starts it; where home couldn't, it
   takes the usual path. It is also sent on when #741's read finds AV1 (`pc_av1` `to=player`) or the read fails
   (reason `unread`); the player that asks next decides by its own UA (PC: home, 720p, youtube.com; Quest: 480p,
   360p, "can't be played here"). A PC whose resolver used to start home now has its player start it, up to about 1 s
   later (inferred, not measured; the tablet's status poll often starts home before either asks). An existing home
   session still answers the resolver. Once a PC player of the ticket was answered with youtube.com (for any reason),
   its resolver gets youtube.com too, until a PC player gets a file or home again: VRChat's resolver is what plays the
   watch link on a PC. This is per client (the daily IP code): a Quest behind the same address (a household, every desk
   test) shares it, so after that PC's youtube.com its resolver gets youtube.com too, and VRChat on the Quest then
   resolves the watch link itself (observed for live streams, world #270; inferred for videos). If that plays, the
   Quest's player never asks the ticket. With
   `PC_AV1=off` there is no read on that path, so a Quest's resolver (a PC UA) gets the plan's mp4, AV1 or not, as before
   #749.
7. on a `.m3u8` ticket with `HOME_ANDROID=on`, `HOME_ANDROID_GROWING=on` and `HOME_RACE_SECONDS` above 0 (default 0, off): Tunelio's build is still
   running after that many seconds (`slow_build`). Home starts beside it and the player gets whichever is ready first
   (`home`/`race_won` when home wins). The build carries on for the next play. With `TICKET_PIN` all players of the ticket
   get the source the first of them was answered with.

Only while a worker that announced `caps=media` is online and today's `HOME_DAILY_BUILDS` / `HOME_DAILY_MB` aren't used
up (YouTube may flag an IP that downloads a lot; "today" is the `METRICS_TZ` day, America/Chicago, and the count is
kept in `home/day.json` across restarts). Otherwise, or when the first segments don't arrive within
`HOME_READY_SECONDS`, the play takes the Tunelio path as before.

**Bursts** (Everything-is-OK#576, owner 2026-11-06, after the home IP's first bot refusals followed 44.7 GB of home
builds in seven hours): a new build also needs room in a rolling hour, at most `HOME_HOUR_BUILDS` (8) builds and
`HOME_HOUR_MB` (15000) MB expected (a build counts its length × its quality's MB/s from its start; one from the worker's
own cache leaves the count), and starts at least `HOME_START_GAP_SECONDS` (45) after the last one. A play held back goes
to Tunelio, and its `build_route` says why (`home_hour`, `home_gap`, `home_day`, `home_big`). Videos of
`HOME_HOUR_MB_EXEMPT_HOURS` (4) and longer skip the MB check, because Tunelio fails on them (#577) and would leave
youtube.com's 360p; they still count in the hour and meet the build cap and the gap. The hour is kept in memory only, so
a restart forgets it. Each is off at 0. `/ops/state` shows the hour's builds and MB and the limit holding now.
A build the worker serves from its own cache asked nothing of YouTube, so it also gives the gap back: the gap then runs
from the last real download (Everything-is-OK#764: a queue warm's cached build held the gap on staging, and the AV1
plays after it found no worker).
**AV1 plays and the gap** (Everything-is-OK#764, the owner's thresholds, 2026-11-13): an AV1 play (a Quest's
`android_av1`, a PC's #741 read) has no other source its players can show, so its home build may start inside
`HOME_START_GAP_SECONDS` unless home is hammering YouTube: a real download (not a cache upload) started in the last
`HOME_AV1_GAP_SECONDS` (10; 0 keeps the whole gap for AV1 plays too), 4 or more real downloads in the rolling hour, or a
bot, rate or potoken refusal at home in the last 15 minutes. Only the gap: the day and hour caps, the hour's MB and the
free streams still hold. Such a start logs `home_av1_gap` (how long after the last real download); `/ops/state` shows
`hammering`. When hammering, the Quest gets its H.264 rung (item 6) and the PC its 720p or youtube.com.

**While Tunelio is down** (`src/outage.js`, Everything-is-OK#1165, owner 2026-12-22): two `/create` failures in a row (a
timeout, a network error or a 5xx) on two different videos, by visitors' builds or the probe, mark it down, with no time
limit. A refusal of the video or a 4xx counts neither way. Until it is back:
- a new play home can take goes home at once, with no wait on Tunelio; a Tunelio build that is ready is still used
  where it would be with Tunelio up (a long video goes home either way);
- a play home can't take tries `/create` once (no size read for its plan first), then gets youtube.com;
- a tablet's status read starts no home build, the play does: browsing would use up the hour's builds. It answers `state`
  `idle` with `plan` `home` and the quality; a home session that is there is reported as ever;
- home's day and hour limits are `HOME_DOWN_LOOSER_PERCENT` (25) higher and its start gap that much shorter: 8 builds an
  hour are 10, 45 s are 36 s. Not the streams, a visitor's allowance or the disk. `/ops/state` shows the limits in force;
- a small probe build (360p, 10 credits when `/create` answers, nothing when it doesn't) runs every
  `TUNELIO_DOWN_PROBE_SECONDS` (120; 0 = none), the first a few seconds after a single failure already, on another video.

Two different videos in a row whose file gave its first byte, a probe's or a visitor's, end it. Discord gets one message
when it goes down and one when it is back. A restart forgets it; the next two failures set it again. `/ops/state` →
`tunelio` has `down`, `downSince` and `failures`; the log has `tunelio_down` and `tunelio_up`.
When a resolver's own `/create` on a plain ticket fails before that (`tunelio_failed`) and home has room, it is sent on
to its player, which starts home, instead of getting youtube.com's 360p. A Quest's player on a plain ticket can't open
home's HLS and gets youtube.com, which it can't open either, so for 30 s its resolver gets youtube.com as well (the
per-client mark above). Known limit: a PC behind the same address whose resolver asks for that ticket in those 30 s gets
youtube.com too, so that load plays at 360p.

**Quality and concurrency** (owner, 2026-10-25): home builds the room's own pick, or `HOME_QUALITY` (1080p) when
the room hasn't picked, but 720p for a video whose 1080p files would be over `HOME_ITEM_MAX_GB` (6 GB by default since #576, about 2.9 h at
1080p; it was `HOME_MAX_GB`, world #240 and #242). Over it even at 720p (about 4.4 h) it is still built at home at
720p, unless `HOME_ITEM_TOO_BIG=tunelio` (then Tunelio, which fails on most such videos, #577; the owner is deciding). It streams, so 1080p starts about as fast as 720p (first segments 6.2 s vs 2.9 s on the
Optiplex, 2026-10-23). The worker runs up to `RELAY_MEDIA_MAX` (4) streams at once and answers "busy" beyond that;
four 1080p plays need about 1.1 MB/s of the home connection's ~12 MB/s upload.

**How:** the server sends the worker `{kind: "media", videoId, quality, token}`. The worker has yt-dlp resolve the
H.264 + AAC stream URLs (they only work from the IP that resolved them), and ffmpeg reads them through a local proxy
that fetches 10 MB pieces with the URL's `&range=` parameter, as yt-dlp does (YouTube throttles a plain read to about
real time), and cuts 4 s MPEG-TS segments without re-encoding. It PUTs each segment and the growing playlist to `/relay/media/<token>/<file>` (relay token) and answers
the job once the first ones are up. Players get `302` to `/home/<token>/index.m3u8` (absolute links, starts at 0); the
resolver gets the "not a video" page. VizVid shows a playlist that is still growing as a live stream with no seek bar
for the whole play, so when the first 8 segments are all the same length (an encode with evenly spaced keyframes, like
long mixes) the worker uploads the whole playlist, `#EXT-X-ENDLIST` included, at once, and a segment asked for before
it arrives is held up to `HOME_SEGMENT_HOLD_SECONDS` (20). Other videos (keyframes at scene cuts) get the growing
playlist: no seek bar on the first play, one for replays and late joiners once the upload is done. With
`RELAY_SPLIT_BY_TIME=on` in the worker's env file (world #250, 2026-10-27; off by default) ffmpeg cuts every 4 s
whether or not a keyframe is there (`-hls_flags split_by_time`, still no re-encode), so every video gets the whole
playlist and a seek bar from the first second: a seek resumes the picture at the next keyframe, a second or two later.
A job that fails after players were sent closes the playlist at its last uploaded segment, and the server marks that
session failed (`cut_short`), so the next play starts over. Whole or short is judged by running time, not segment count:
a copy within 10 s of the video's length is whole even with fewer segments than predicted (Everything-is-OK#780), the
rule the worker cache uses too. A worker that knows its copy isn't whole (an upload refused, ffmpeg failing or ending
short of the video) sends its closing playlist with `x-media-failed: 1`, and the server fails that session even when its
playlist was growing or had already ended (Everything-is-OK#781). A copy whose only failure was its closing playlist
upload (every segment sent, within 10 s of the video) is closed unmarked and cached. A failed session someone is still
playing is set aside, not deleted, when the next play of its video starts a new one (`home_set_aside`): its players
play on to where it ends, and the sweep removes it once nobody has fetched from it for 5 minutes. Media Foundation
opens a growing playlist as live, at its end, with the clock from 0 (2026-10-23, Everything-is-OK#111: picture ~7 min
ahead of the captions), so a player is held up to `HOME_SETTLE_SECONDS` (10) when the upload rate says the rest is due
by then, and gets the finished playlist (`home`/`settled`; `home_first_segment` logs where each session's first
player started). A video of `HOME_STAY_HOURS` (3) or longer keeps a PC player on its growing home playlist rather than
sending it to Tunelio for a seek bar (`home`/`stayed`; a Quest's `.m3u8` ticket follows `HOME_ANDROID_GROWING`; Everything-is-OK#577,
2026-11-06: players of 10-12 h videos were held 72-90 s for Tunelio builds that then failed). A growing session a PC
player was moved off (to Tunelio, kept for a Quest with `HOME_ANDROID_GROWING`; a PC visitor's tablet status of the
video starts and marks it the same way, with no play) that no player has fetched anything from
is dropped, when `HOME_IDLE_SECONDS` is set (default 0 = off since 2026-11-28, while the owner decides the late-Quest
trade-off below; staging sets 30), that many seconds after it was last handed to a player (a home answer or pin) or shown on a tablet's
status: the worker's next upload gets 410, so it kills ffmpeg, stops downloading and uploading, and keeps no half copy;
its stream slot frees at once and its files go (`home_idle`, `home`/`idle`; Everything-is-OK#1069, staging 2026-11-27: a
2 h 19 min build uploaded for minutes with no fetch at all). One fetch exempts a session for good, so a paused player is
never cut off. A stopped build counts its EXPECTED MB against the day (length × 0.57 MB/s, the 1080p rate, at every quality, so a
720p build counts 1.5× its own estimate; on staging 1.6-2.1× its real size, a deliberate safe-side count) and stays in the hour (at its quality's rate); a Quest's next ask builds the video
at home again, growing (from 0, no seek bar until it ends, not in step with the room: the trade-off the owner is
deciding, Everything-is-OK#1074), a PC's still goes to Tunelio. That rebuild takes the stopped build's MB over in the hour (one expected
build of the video, counted from the rebuild, never two), while the day counts both, the stopped build at its expected
MB and the rebuild at its real MB, on the same safe side (two downloads, one expected build in the hour: repeated cycles
are held by `HOME_HOUR_BUILDS`, the start gap and the day caps). Sessions are saved
next to their files and reloaded on restart (a deploy doesn't cut plays off, and the worker retries its uploads through
it); the day's use is saved too. Files are kept `HOME_KEEP_HOURS`, oldest finished first out above `HOME_MAX_GB`
(8 GB), never one that is building or was fetched by a player in the last 5 minutes (`home_evict` logs each one,
`home_loaded` the stored size and cap at start). A build counts its expected final size against the cap from its start
(its whole playlist's segments at the rate of those here, or its length × ~0.57 MB/s before the first), so room is made
before it grows; `/ops/state` home `expectedMb` is that total. Since sessions being built or played stay, the cap can
be passed, so the disk itself has a floor, `HOME_FREE_FLOOR_GB` (3; 0 = off). A build starts only if the disk's free
space, less what the unfinished builds and it will still grow, stays above it (finished sessions are evicted for it
first, `home_evict` why `disk`; otherwise `home_no_room` and the play goes elsewhere), and a build is stopped when free
space falls under half of it (2026-10-30: two long 1080p plays filled the Linode's disk).

**Seeking ahead** (Everything-is-OK#367; `HOME_SEEK_WANT=on`, default off, so production keeps the in-order upload while
Everything-is-OK#727, a black screen after far seeks on staging, is open; off is the pre-#367 upload on a keyframe-cut
worker, while one with `RELAY_SPLIT_BY_TIME=on` still starts the fill runs below when run 0 stops short): a segment a player waits for that isn't next in line (a seek past the upload)
is the session's want (`home_want`), named in every answer to the worker's uploads (`x-media-want`) until it is here. A
copy from the worker's cache jumps there and sends the skipped segments at the end (`media_jump`). With players at
different points, the newest want goes first, then any other segment a player is still held for; only segments the
playlist lists are wanted. An upload that fails for good after a jump ends the job as before, but the hole is then
before the end, not after it: those segments 404 after the hold, and the session never ends, so the next play after
`STALE_MS` starts over.

A fresh build with a whole (predicted) playlist does the same with a second ffmpeg: for a want no run will reach within
a few seconds, the run heading there stops at it and a new one starts at it (`-copyts -ss`, `-start_number`; `media_jump`
with `cached: false`), at most two at once. When none is left, fill runs (`media_run`) make what is still missing, so the
whole copy still reaches the worker's cache. A growing playlist has no far segments to want and stays one run.

**The worker's cache** (`relay/cache.js`, owner 2026-10-23: "be aggressive, the Optiplex has lots of disk"): every
stream that finishes whole stays on the Optiplex too, one folder per video and quality, least recently used out above
`RELAY_CACHE_GB` (40; 0 = off; in the worker's env file; 440 on the Optiplex's 492 GB volume, #242). A later home job for it, after the Linode's copy expired, is
uploaded from that disk without yt-dlp or YouTube: faster, and no download from the home IP. Those uploads carry
`x-media-cached: 1`, so the server counts them as `home`/`cache_hit` and `home_today`/`cache_mb`, not against
`HOME_DAILY_BUILDS`/`HOME_DAILY_MB` (which exist for YouTube downloads). It lives in systemd's `CacheDirectory`,
`/var/cache/japharsworld-yt-relay/media`, or `RELAY_CACHE_DIR`. The Optiplex's root volume is 100 GB of a 954 GB disk
(the rest is unallocated in `ubuntu-vg`, 2026-10-23); a bigger cache wants its own volume mounted there (below). The
server's daily cap is checked before the job, so once it is reached even a cached video isn't asked for.
Each copy records its stream format (`FORMAT` in `relay/cache.js`, 3 since 2026-10-30); a copy of another format is
deleted when it is looked up and made again. `RELAY_CACHE_KEEP_FORMAT_2=on` (production's worker only, off by default;
owner on Everything-is-OK#787, 2026-11-15) serves format 2 copies as they are instead: production's worker has only
ever made single-run keyframe builds, the same as this code with split-by-time off, so its ~440 GB cache isn't
downloaded again from the home IP. Staging's worker leaves it off (its format 2 copies may be jumped builds). The
worker's `start` log line shows it as `cacheKeepFormats: [2]`.

    sudo lvcreate -L 500G -n media ubuntu-vg && sudo mkfs.ext4 -L jyt-media /dev/ubuntu-vg/media
    echo 'LABEL=jyt-media /var/cache/japharsworld-yt-relay ext4 defaults,noatime 0 2' | sudo tee -a /etc/fstab
    sudo systemctl stop japharsworld-yt-relay && sudo mkdir -p /var/cache/japharsworld-yt-relay && sudo mount /var/cache/japharsworld-yt-relay
    echo RELAY_CACHE_GB=440 | sudo tee -a /etc/japharsworld-yt-relay.env && sudo systemctl start japharsworld-yt-relay

Fresh stream URLs often answer `403` for a while before they work (0.1–2.6 s, once 22 s, 2026-10-23); the worker's
proxy keeps asking every second for up to 30 s, so a start can take up to `HOME_READY_SECONDS` (40).

Measured 2026-10-23 on the Optiplex (ffmpeg 8.0.1, uploads only counted): first segments 2.9 s after the job at 720p
(yt-dlp 2.4 s), 6.2 s at 1080p; a 22-minute 720p video (216 MB) in 9.2 s. Uploads from home run ~12.6 MB/s.
`/ops/state` shows `home` (workers, today's use, sessions).

The worker needs ffmpeg on the Optiplex (`relay-setup.sh` installs the distro's); without it the worker doesn't
announce `media`. `RELAY_MEDIA=off` in `/etc/japharsworld-yt-relay.env` turns it off at home.

## Channels link monitor

`monitor/` is a separate small Python service (systemd timer every 15 minutes) that keeps the world's Channels tab
working: it checks every slot's 24/7 stream, swaps restarted streams into the slot playlists, runs the flash check
(through a worker on the owner's Optiplex), and publishes `docs/sleep-list.json` and `docs/sleep-thumbs.jpg`.
See [monitor/README.md](monitor/README.md).

## Metrics

Usage counts for the owner: per day (per hour at most), never per person. No IPs, search text, video IDs, ticket numbers or
VRChat user/instance IDs are stored. Details, what is deliberately not collected, and how to turn it off:
[claude/metrics.md](claude/metrics.md).

- **The search service** (`src/metrics.js`) counts searches (by language, source, failures, latency), "more results",
  plays (by route and length), captions, Tunelio credits spent, join pings (the bare search URL the world loads after join)
  and active shards per hour. Counts are written to `/var/lib/japharsworld-yt/metrics.db` every minute and at shutdown.
- **The poller** (`metrics/poll.js`, `japharsworld-yt-metrics.timer`, about every 15 minutes) records the VRChat world
  (production and TEST) and group numbers, and once a day Tunelio's balance and GitHub stars, downloads and traffic. Its
  secrets are in `/etc/japharsworld-yt-metrics.env` (root only).
- **Reports**: a daily Discord summary just after midnight America/Chicago (the day just ended) and a weekly one on Mondays (`ALERT_WEBHOOK`).
- **`GET /stats`** (HTML with inline SVG charts), `/stats.json` and `/stats/export.csv`, behind `STATS_TOKEN`
  (`?token=` or `Authorization: Bearer`).

- **`node tools/prom.mjs '<query>'`**: read-only PromQL against Grafana Cloud's Prometheus (what the dashboard and
  alerts read; claude/monitoring.md), through Grafana's data source proxy with `GRAFANA_URL` and `GRAFANA_SA_TOKEN` from
  `.env`. `--at <time>` for an instant in the past, `--range 24h [--step 5m] [--end <time>]` for each series' changes,
  `--alerts` for the project's Grafana alert rules that are not Normal (`--all`: every rule in the stack).
  It prints the time read, never the token or the stack's address, and exits 1 on any error (30 s limit, `--timeout`).
  In a git worktree, which has no `.env`, it reads the main clone's. Only production sends
  `eiok_*` metrics (2026-12-03); staging is read with `node tools/ops.mjs --staging`.

Setup is automatic on deploy (`deploy/metrics-setup.sh`). Tests: `npm test` (`test/metrics.test.js`,
`test/vrchat.test.js`, `test/report.test.js`, `test/prom.test.js`).

## Server

One-time setup on a Debian/Ubuntu box, as root (safe to re-run; leaves other services alone):

```sh
curl -fsSL https://raw.githubusercontent.com/Cheffromspace/japharsworld-yt/main/deploy/bootstrap.sh | bash
```

After that, `japharsworld-yt-update.timer` deploys `main` every 5 minutes, rolls back if the new version
fails its health check, and updates yt-dlp daily.

Settings live in `/etc/japharsworld-yt.env`. Logs: `journalctl -u japharsworld-yt -f`.

The login shell (each server, and the Optiplex): `bash deploy/shell-setup.sh prod|staging|optiplex` as root, from the
checkout, installs stock neovim and bash-completion and writes `/etc/profile.d/eiok-shell.sh`: a prompt
`user@<label>:path` with the host's label coloured (Tokyo Night: prod orange, staging magenta, Optiplex green),
`EDITOR=nvim`, `vi` → nvim, coloured `ls`. Run it again after a rebuild; it is safe to repeat.

Without SSH: `GET /ops/state` (builds in flight and recently finished, holds, relay workers, the speed probe, the
deployed commit) and `GET /ops/events?event=a,b&minutes=&limit=` (the service's recent log events, kept in memory
since the last restart), behind `STATS_TOKEN`. Both are read only and redacted (`src/ops.js`): an allowlist of fields,
so video IDs, ticket numbers, shards and User-Agents stay on the server. `node tools/ops.mjs state | events --event
tunelio_link,build_failed` reads them with `STATS_TOKEN` from `.env`.

Player test kit (kept on purpose, 2026-10-23): `/hls-test/<hex>.m3u8` serves test playlists and slots from
`<db dir>/hls-test/`, `/hls-test/<hex>/<file>` hand-copied segments and playlists (a missing segment is held up to 10 s).
The VRPlayer TEST world bakes slots 01–11 (`/hls-test/7e570000000000NN.m3u8`; what each holds is listed in
`src/slots.js`; 08–11 are the Quest audio master variations). The slots are refilled with
`POST /ops/slots/refill[?id=<video>&force=1]` (20 credits, `SLOT_REFILLS_PER_DAY` a day, refused while the links
still have 2 hours left) and read with `GET /ops/slots`: `node tools/ops.mjs refill` starts one and waits for the
builds, `node tools/ops.mjs slots` shows what the slots hold and when they expire. Test plans: `POST
/ops/plan?id=<video>&mode=<start|adaptive|direct|lower|clear>&minutes=<1-240>` (`node tools/ops.mjs plan --id <video>
--mode start`; `GET /ops/plan` lists them) gives that video's plays the plan whatever the prediction, the room's pick
or the pacer say, so a test can play the 360p `start` plan on demand. The plan is held in memory, and a restart clears it.
Forced limits, staging only (Everything-is-OK#545): `POST /ops/limit?mode=<daily_limit|rate_limited|clear>&(id=<video>|me=1)&minutes=<1-240>`
(`node tools/ops.mjs --staging limit --mode daily_limit --me`; `GET /ops/limit` lists them) answers that video, or
the caller's own visitor key, as over the daily allowance (`daily_limit` for a Quest or Android player, youtube.com
for a PC) or the per-minute limit (`429 rate_limited`), trusted IPs included, until it lapses (default 30 min, memory
only). It exists only when `PUBLIC_URL`'s host starts with `staging`; production (and an unset `PUBLIC_URL`) answers
`403 not_staging` and never matches a play (`src/forced.js`).
A forced `daily_limit` refuses every video, already-built and pinned ones too, where the real limit only gates new paid builds, so "try one that's already playing" is stricter under it.
`me=1` covers every client on the caller's IP (from home: the Quest and the PC alts together); `id=` limits just one video.

## Development

```sh
npm install
npm test             # offline: test/netguard.mjs fails a test (or, outside a test, its file) that connects to another host
node src/server.js   # http://127.0.0.1:8790
```
