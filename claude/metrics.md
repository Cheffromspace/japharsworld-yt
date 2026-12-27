# Metrics

Usage numbers for the VRChat world **Everything is OK**, reported to the owner. Privacy is a hard rule: **only counts per day
(per hour at most) are stored, never per-person events.**

## What is collected

### From the search service (`src/metrics.js`, inside `japharsworld-yt`)

Counted in memory and written to SQLite every minute and at shutdown (SIGTERM). One row per day, metric and key
(`daily` table); days are calendar days in `METRICS_TZ` (default `America/Chicago`).

| Metric | Key | What |
|---|---|---|
| `search` / `search_lang` | – / VRChat language (16 codes) | searches with a query |
| `search_source` | `worker` `local` `api` | where the search ran (relay worker, the Linode, Data API) |
| `search_fail` | HTTP status (`429`, `502`) | failed searches |
| `search_ms` | latency bucket (ms upper bound) | for p50/p95; buckets merge across restarts |
| `more` / `more_fail` | – / status | "More results" loads |
| `play` | – | videos played, **once per room**: the first load of a video in a shard counts; the other players in the instance, late joiners and replays don't, until 3 hours after it was counted (held in memory only). Counted when the ticket's answer goes out to a player; a held play whose player left before its hold ended is not counted (logged `play_gone`, Everything-is-OK#1029) |
| `play_route` | `tunelio-progressive` `tunelio-hls` `tunelio-adaptive` `home` `youtube-live` `youtube-fallback` | `home`: streamed from the owner's home connection (README, "Home relay playback") |
| `home` | `start` `ready` `failed` `capped` `defer` `timeout` `cache_hit` `settled` `settle_timeout` `other_quality` `uneven` `stepdown` `no_room` `race_won` `stayed` `idle` | home relay sessions (src/home.js): started, first segments in, failed; new sessions refused by the daily cap; resolvers sent on; players that waited `HOME_READY_SECONDS` and went to Tunelio instead; `cache_hit`: a session the worker uploaded from its own cache (relay/cache.js), not counted against the daily cap; `settled` / `settle_timeout`: a player held for a growing playlist to finish (src/home.js settle) that got it / didn't; `other_quality`: a play kept on its home session at another quality because the room's quality could not be built at home (#127); `uneven`: a long play whose home playlist grew (keyframes at scene cuts), given up for Tunelio (#127); `stepdown`: a session built at 720p instead of 1080p because its 1080p files would be over `HOME_ITEM_MAX_GB` (world #240); `no_room`: a build not started, or stopped, to keep `HOME_FREE_FLOOR_GB` of the disk free (2026-10-30); `capped_hour` / `spaced`: a build held back by `HOME_HOUR_BUILDS` or `HOME_HOUR_MB`, or by `HOME_START_GAP_SECONDS` (#576); `too_big`: a video over `HOME_ITEM_MAX_GB` even at 720p, sent to Tunelio with `HOME_ITEM_TOO_BIG=tunelio`, once per video an hour (#576); `stayed`: a PC player of a video of `HOME_STAY_HOURS` or longer kept on its growing home playlist instead of waiting for Tunelio (#577); `idle`: a growing build a PC player was moved off and no player ever fetched from, dropped `HOME_IDLE_SECONDS` after it was last handed out so the worker stops (Everything-is-OK#1069; off by default since 2026-11-28, so 0 unless a box sets it: staging sets 30) |
| `channel` | `redirect` `unavailable` `unknown` `unreadable` | `/v1/ch/<key>` answers (src/channels.js): sent to the slot's watch link; a spare, removed or hidden slot (#776); an unknown key; a monitor status that can't be read, which refuses every Quest Channels play (`unreadable`, Everything-is-OK#967; counted as `unavailable` before). No slot keys or video IDs stored. `unreadable` and `unavailable` exported from 0 |
| `http_5xx` | a route: `captions` `channel` `health` `hls` `hls-test` `home` `ops` `other` `outcome` `page` `quality` `relay` `report` `search` `stats` `ticket` | a request answered 5xx that the service didn't mean to give, by route (src/server.js: a route that threw, or a 5xx from nowhere in its code; the by-design 5xx answers `youtube_failed`, `captions_failed`, `upload_broken`, `channel_unavailable` are left out, `BY_DESIGN_5XX`), Everything-is-OK#967. A count of the service's own faults, nothing about a visitor. Every route exported from 0. For the alert `eiok-server-errors` |
| `video_fail` | `captions` `build` `home` | different videos the service had trouble fetching or captioning (src/videofail.js, Everything-is-OK#967): a visitor's caption request got none (once per video per 6 h); a Tunelio build `/create` accepted failed or timed out (`build_failed`, once per video per hour); a home relay session failed (once per video per hour). The IDs that dedupe it stay in the search service's memory, each dropped by its own timer when its window ends (6 h at most, as the privacy page says); only the three counts are stored and exported, from 0. For the alerts `eiok-captions-failing`, `eiok-builds-failing`, `eiok-home-failing` |
| `transfer` | `linode` `home` | MB sent by each host (src/net.js): the Linode counts its own `/proc/net/dev` every minute, the home worker's relay polls carry its counter. Exported as `eiok_transfer_bytes{host, period=today|month}` for the transfer alerts (owner, 2026-10-24); byte totals only |
| `home_why` | `tunelio_off` `long` `pacer` `tunelio_failed` `av1` `tunelio_slow` `slow_build` `budget` `cap` `near_budget` `tunelio_busy` | why a session went home, once per session (`budget`, `cap`: over a spend limit, src/spend.js; `near_budget`: past `SPEND_HOME_FIRST_PERCENT` of the hour or day budget; `budget`: the shared hour/day/month budget (`cap` no longer: since 2026-11-04 a per-minute cap sends the play to youtube.com, not home); `tunelio_busy`: `TUNELIO_BUSY_BUILDS` Tunelio builds running; `av1`: an AV1 Tunelio build on a `.m3u8` ticket, `HOME_ANDROID=on`, or a PC player's AV1 Tunelio mp4 on a plain ticket, `PC_AV1=on` (Everything-is-OK#741); `tunelio_slow`: a Tunelio call timed out in the last `TUNELIO_SUSPECT_SECONDS`; `slow_build`: a `.m3u8` ticket's build outlasted `HOME_RACE_SECONDS`) |
| `build_route` | `home` `tunelio` `youtube` | videos newly built, by where (2026-11-04, src/server.js routeEvent): a new home session, a paid Tunelio build, or youtube.com for a play no source took (a spend limit with home full). Each video counts once an hour per route, so a play's several `/create` calls (adaptive's two qualities, a downgrade) count once. The journal's `build_route` event comes for every call (`counted` marks the counted one) and adds why, home's streams, Tunelio's builds and the credits so far; no video in the count |
| `home_start_s` | seconds bucket | session start to its first playlist |
| `play_fallback` | `disabled` `paused` `tunelio_failed` `too_long` `av1` | why a video went to YouTube at 360p (`too_long`: a PC under `VIDEO_MAX_HOURS`, Tunelio refused it and home took no build; over the cap counts as `ticket_too_long`; `av1`: a PC whose Tunelio 1080p and 720p mp4s were both AV1 and home couldn't take it, Everything-is-OK#741) |
| `ticket_restricted` | – | a ticket answered `restricted` (an age-restricted video, world #305: the player's fast 403 or the tablet's status), per request, no video |
| `ticket_limited` | – | a ticket request over `TICKETS_PER_MINUTE_PER_IP`, or a video player's over `TICKET_PLAYER_PER_MINUTE_PER_IP` (429 `rate_limited`), per request, no IP; the `ticket_limited` event (kind ticket or player) once per IP while it refuses |
| `ticket_daily_limit` | – | a Quest (`.m3u8` ticket) or Android play over its visitor's own limits (daily allowance or a per-minute build cap) answered `daily_limit` (a fast 403 for the player, a failed status for the tablet) instead of a youtube.com link it can't open; per request, no IP or video |
| `allowance` | `credits` `home_builds` `home_mb` | a visitor used up a daily allowance (src/allowance.js), once per visitor, day and kind; no IP. The counts per IP behind it are in memory only, never stored or logged, and dropped at the day's end (a sweep every minute). No raw IP is kept anywhere: every per-visitor key is the day's HMAC code of the address (src/ipkey.js, a random key per reporting day, memory only). The latest picker's code rides, in memory only, on the adaptive session so the upgrades are charged to them, let go once every rung has started or after 12 h (never saved); a PC player of a plain ticket answered with youtube.com leaves a mark under the room, ticket and that client's code, in memory only, so the same client's resolver gets youtube.com too (Everything-is-OK#749), dropped by the minute sweep when the video's length plus `TICKET_PIN_MARGIN_MINUTES` (15) has passed or at the day's key change, whichever is first (Everything-is-OK#782); home MB is counted at the session's quality (1080p 0.57 MB/s, 720p 0.38). Defaults (2026-11-04): 1500 credits, 25 home sessions, 60,000 MB per IP a day, under HOME_DAILY_BUILDS 40 and HOME_DAILY_MB 120,000. The `allowance_reached` event (kind, route youtube) comes with it |
| `ticket_too_long` | – | a ticket answered `too_long` (world #420): over `VIDEO_MAX_HOURS` on every platform, or under it on a Quest's ticket when Tunelio refused the video for length or size and home took no build, or (Everything-is-OK#749) a Quest on a plain ticket whose 720p and lower rungs' mp4s (`QUEST_AV1_QUALITIES`) were all AV1 or failed, and that ticket's `.m3u8` status after it; the player's fast 403 or the tablet's status, per request, no video |
| `play_platform` | `pc` `android` | once per room and platform (a mixed room counts one of each), from the ticket request (`playPlatform` in src/playback.js): a `.m3u8` ticket or an Android player (AVPro's ExoPlayer, Unity's stagefright) is `android`; the PC's player (NSPlayer/WMF) or VRChat's resolver from Windows is `pc`; anything else none. **Undercount before Everything-is-OK#586** (the prod deploy of it is on the dashboard's Deploys markers; built 2026-11-06): the resolver's requests counted no platform, so a PC play whose resolver got the redirect (its player then opens the link, not the ticket) was not counted `pc` (27 such play events in 24 h on prod, 2026-11-06). `pc` before that date is low and the PC/Quest ratio across it isn't comparable. `android` is in practice unchanged: it gains only a resolver UA from Android, none seen on prod. An empty User-Agent counts `pc` (as before; `clientKind` takes it for the PC player) |
| `play_length` | `lt10m` `lt1h` `lt3h` `longer` `live` `unknown` | length bucket of the played video |
| `tunelio_create_ms` | latency bucket | Tunelio `/create` |
| `video_report` | `<who>:<kind>`: `visitor` `tester` × `frozen` `stutter` `sync` `sound` `load` `quality` `resync` `autoresync` | a video report from the world (`/v1/<shard>/r/<who>/<kind>`, world #353, 2026-10-29): the Tester tab's problem buttons, Resync presses and the world's stall watchdog reloads. At most one per shard, who and kind per 10 s (every press is still logged, with the device class and the shard's play, never counted per shard or ticket). Exported as `eiok_video_report_total{who,kind}`, every pair from 0 |
| `play_outcome` | `<who>:<platform>:<plan>:<outcome>`: `visitor` `tester` × `pc` `android` × `home` `adaptive` `lower` `direct` `channel` `link` `unknown` × `f5` `f10` `f20` `f30` `f45` `f60` `f90` `fmax` (first frame within that many seconds), `einvalid` `edenied` `erate` `eplayer` `eunknown` (VizVid gave up, its class), `timeout`, `after` (gave up after a first frame), `left` (the room moved on first) | one play on one client (`/v1/o/...`, world #274), no shard, ticket or video. A ceiling of 600 a minute (`outcomeCapPerMinute`), and 30 a minute per client (`OUTCOME_PER_MINUTE_PER_IP`, on the keyed code): over either the answer is the same and nothing is counted; over the per-client limit nothing is logged either. Exported as `eiok_play_outcome_total{who,platform,plan,outcome}`, seen sets only, and `eiok_play_first_frame_seconds{who,platform}`, a histogram. No release label: compare releases by time |
| `quality_pick` | `720p` `1080p` `auto` | a room picked a playback quality (or Auto) on its tablet |
| `adaptive` | `plan_lower` `plan_direct` `plan_adaptive` `plan_start` `master` `upgrade` `upgrade_served` `upgrade_failed` `paced_off` `defer` `android_progressive` `hls_ticket` `quest_mp4` `quest_skip` `reload_before_upgrade` `reload_after_upgrade` `android_av1` `android_av1_rung` `pc_av1` `quest_av1` `start_one_step` `start_mid` | playback plans (src/adaptive.js): the plan each video got (`plan_start`: adaptive from a 360p first rung), adaptive masters served, upgrades (720p/1080p rungs) started / served / failed, plays the pacer kept at 720p, resolvers sent on; Quest players sent progressive, `.m3u8` tickets; the same player loading a master again, after or before it was served a higher rung (the freeze proxy: the player is told apart by a hash of address and User-Agent held in memory with the session, never stored); `quest_mp4`: Unity's Android player (a Quest's fallback player) on a `.m3u8` ticket, answered with the mp4; `quest_skip`: AVPro on a `.m3u8` ticket sent on at once for a long or HLS-failed video, so the Quest gets to that player (Everything-is-OK#584); `android_av1`: a `.m3u8` ticket whose Tunelio HLS build is AV1 (Quest 2 can't decode it); `android_av1_rung`: a Quest asked for a higher rung whose build is AV1 and got the best H.264 rung below (`HOME_ANDROID=on`), once per session and rung; `pc_av1`: a PC player on a plain ticket whose Tunelio mp4 build is AV1 (sent home, else to the 720p rung, else youtube.com; `PC_AV1`, Everything-is-OK#741; a plain ticket's resolver is counted here too and sent on to its player, Everything-is-OK#749); `quest_av1`: a Quest on a plain ticket (player or resolver) whose Tunelio 720p mp4 is AV1 (sent to the 480p or 360p rung, else "can't be played here"; `QUEST_AV1`, Everything-is-OK#749); `start_one_step` / `start_mid`: a start session whose master listed 360p and 1080p only (its 1080p predicted ready within `ADAPTIVE_START_STEP_SECONDS`) / 360p, 720p and 1080p, once per session |
| `cc_list` / `cc_list_lang` | – / VRChat language or `native` | "Show captions" (list loads) |
| `cc_track` / `cc_track_lang` | – / track language (`en`, `pt-BR`, `zh-Hans`) | tracks picked on the tablet |
| `cc_outcome` | `tracks` `none` | a track-list lookup's result, once per video and result per 6 h (world #428), so `increase()` over 6 h reads as distinct videos. The IDs that dedupe it stay in the search service's memory; only the two counts are stored and exported, both from 0. For the alert `eiok-captions-empty` |
| `cc_unavailable` | reason (`no_captions`, `no_track_in_language`, `temporarily_unavailable`, `nothing_playing`, `failed`, …) | "not available" answers |
| `yt_refusal` | `<where>:<class>`: `home` `linode` `staging` × `bot` `rate` `forbidden` `potoken` `restricted` `other` (`restricted`: an age gate, the video's verdict, never a back-off or alert; world #305); also `flash:<class>`, exported from the monitor DB (the flash-check worker, owner 2026-10-26: only the class is kept, as a monitor event) | a YouTube lookup that failed (src/refusal.js, owner 2026-10-25): the home relay worker sends only the class with its failed job (or `rate` for a caption track that failed after its list), the Linode counts its own searches and yt-dlp runs. Anything else lands as `other`; the error text, query and video never reach the count |
| `credits` | `playback` (10 per successful `/create`), `captions` (6 per `/transcript`), `probe` (the speed probe below), `test` (player test slot refills, `src/slots.js`) | Tunelio credits spent |
| `unhandled_rejection` | – | a promise in the service rejected with nobody waiting on it and the service carried on (`src/server.js` `catchRejections`, 2026-11-10); a count of the service's own faults, nothing about a visitor. Exported from 0. The `unhandled_rejection` log event carries the error's class, its code and code locations, never its message |
| `join` / `join_lang` | – / VRChat language | the bare search address the world loads once after join (answered `400 empty_query`). Only visitors who **allow untrusted URLs** send it: the closest thing to a per-language join count. **Not the Unity editor's** play-mode loads (an agent's test run loads the same address; Everything-is-OK#1153): those count under `editor`. A search with nothing typed after the arrow (the tablet's own prefill, `qLen` 257 in `search_shape`) is counted here too, as before |
| `editor` | `join` `search` `cc_list` | loads from the **Unity editor** (play mode, ClientSim: our own test runs; Everything-is-OK#1153), by what they were: the bare search address (instead of `join` and `join_lang`), a search with a query (instead of `search_lang` only: `search` still counts it, it is the load and the failure rate's denominator), a caption list load (instead of `cc_list_lang` only: `cc_list` still counts it). No language, no text. See "Telling the editor apart" below |

`gauges`: `credits_remaining` (the last `X-Credits-Remaining` seen each day); `home_today` with keys `mb` `builds`
`cap_mb` `workers` `cache_mb` (MB uploaded from the worker's cache today) `hour_mb` `hour_builds` (the rolling hour's builds and expected MB, #576) (the home relay's use today, its cap and the media workers connected; set every minute while the home relay is on, numbers only; the exporter sends Grafana today's rows only, Everything-is-OK#1124).
`hourly`: `shard`, one row per hour and shard (0–7) that saw any request. Instances pick a shard at random, so the
number of rows in an hour roughly counts busy instances; two instances on one shard count once (a lower bound).

### Tunelio speed probe (`src/probe.js`, inside the search service)

Owner, 2026-10-21: track Tunelio's build speed over time (visitors' builds are too few to show a trend); first hourly,
then every 20 minutes ("I'm paying for the service and I need it to be reliable"), hourly again from 2026-10-23 (20
minutes cost ~720 credits a day). Every `TUNELIO_PROBE_MINUTES` (default 60, at least 20, plus a random quarter of it, at most 10 min; 0 = off), only while no
visitor's build or held player is in flight: one search through the relay worker (never the Linode or the Data API),
a random 12–30 min result this process hasn't probed, one `/create` at `TUNELIO_PROBE_QUALITY` (default 1080p;
10 credits, `credits`/`probe`), then the first byte of the progressive mp4 or, on alternate runs, the HLS playlist and
its first segment. Every 3rd run builds the same video at 720p and 1080p at once instead (20 credits; rows
`tunelio:pair720` and `tunelio:pair1080` with `hls` 0/1): does 1080p build at the 720p rate per MB, and do two builds
at once slow each other (an adaptive play builds both). About 770 credits a day in all (runs average ~25 min). One `polls` row per run, source `tunelio:progressive` or `tunelio:hls`: `ok`, `warm` (answered in
under 2 s, so Tunelio already had the file: no speed values), `create_s`, `start_s`, `playlist_s` (HLS), `mb`,
`mb_per_s`, `minutes`. Numbers only: the probed video's ID stays in memory and the service log. The video is a
random public one, not anything a visitor searched or played. Due time and run count live in `meta`
(`tunelio_probe_next`, `tunelio_probe_runs`) so restarts don't probe early.

While Tunelio is down, or its last `/create` failed (`src/outage.js`, Everything-is-OK#1165), a small build runs as well
every `TUNELIO_DOWN_PROBE_SECONDS` (120; 0 = off), also while visitors play and with `TUNELIO_PROBE_MINUTES=0`: one
`/create` at 360p and the file's first byte, for a video the last search returned and no run used (a new search only
when that list is empty, at most every 10 minutes). It writes no `polls` row, only a `tunelio_probe` log line with `why`
`outage`. Cost: a failed `/create` takes no credits (observed 2026-12-22: 4 timeouts and 3 503s, 0 credits off the
balance), so an outage costs about two answered ones, 20 credits (`credits`/`probe`), and a single failure at most one,
10. Ceiling while it is down: were every `/create` answered and no file ever came, 30 an hour, 300 credits an hour until
it ends. While it is up, each single failure starts a run of its own 5 s later, so many failures that never make two in
a row can pass that: one every 30 s gave 72 runs, 720 credits, in an hour on a mocked clock (2026-12-22); never seen live.

Connection-drop check (`TUNELIO_DROP_MINUTES`, off by default; Everything-is-OK#361): after a progressive run, the link
that run paid for is read for that many minutes at playback speed (the file's own rate, at most 0.45 MB/s) and resumed at
the byte reached after every cut. The read is skipped if a visitor's build or held player is in flight when it would
start; that is checked only then, so a visitor who arrives during a read doesn't stop it. No extra credits; at 10 minutes
up to 270 MB inbound per read, about 11 reads a day at the hourly probe. Daily counter `tunelio_drop`, keys `minutes`,
`cut`, `reopen_ok`, `reopen_fail`, `open_fail` (three first opens in a row failed, so the read never started), exported as
`eiok_tunelio_probe_read_minutes_total`, `_cuts_total`, `_reopen_fail_total` and `_open_fail_total`. The log lines
`tunelio_drop_open`, `tunelio_drop_cut`, `tunelio_drop_reopen` and `tunelio_drop` carry clock times and
numbers only, no link or video, so a cut can be lined up with a client's freeze. The video is the probe's random public
one, so no visitor data is involved. It doesn't count as busy.

### From the poller (`metrics/poll.js`, `japharsworld-yt-metrics.timer`)

About every 15 minutes (`OnUnitActiveSec`, randomized: VRChat asks not to poll on the clock):

- **VRChat** `GET /api/1/worlds/{id}` for production (`wrld_63bed747…`, `EverythingIsOKPublish.WorldId`) and TEST
  (`wrld_471c100d…`): `visits`, `favorites`, `occupants`, `publicOccupants`, `privateOccupants`, `popularity`, `heat`,
  `capacity`, `version`, `updated_at`; and from the world's public instance list, occupants summed per access type
  (`occupants_public` / `_friends` / `_invite` / `_group`) plus the number of instances. Instance IDs are read in memory
  and dropped.
- **VRChat group** `GET /api/1/groups/{id}`: `memberCount`, `onlineMemberCount`, when `VRCHAT_GROUP_ID` is set.

About every minute (`japharsworld-yt-occupants.timer`, `poll.js occupants`; owner, 2026-10-21): one request, the
production world only, keeping `occupants`, `publicOccupants`, `privateOccupants` and `visits` (and a new `version` as a
release). About 5,800 poll rows a day, kept 90 days like the rest.

- **Tunelio plan** (`tunelio_plan` / `days_to_renewal`): days to `TUNELIO_RENEWS_DAY`, computed every pass, for the credit pace alert. No call to Tunelio.
- **Tunelio** `GET /credits` (free): balance and plan, every pass. Tunelio has no API for the wallet funds that
  auto-renew pays from, so the poller watches what it can (see Reports).
- **Releases** (`releases` table): each world's `version` the first time it is seen, at VRChat's `updated_at` (the
  upload time), and the world repo's GitHub release tags (`vYYYY.MM.DD[.N]`, `GITHUB_RELEASE_REPO`) at their publish time, one API call per poll (world #413).

Once a day:

- **GitHub** for `GITHUB_REPOS` (default `Cheffromspace/japharsworld-yt,Cheffromspace/Everything-is-OK`): stars, forks,
  watchers, release download totals; with `GITHUB_TOKEN` also traffic (views, unique visitors, clones, unique cloners)
  per day, since GitHub keeps only 14 days. Without a token the private world repo is skipped.

Poll rows: `polls` (one row per poll, source and metric) for 90 days; `poll_daily` (min / max / last per day) forever.

### Read, not copied

- **Channels monitor**: per-slot uptime, restarts and flash-check results, and which slots are down now, are read from
  its own database (`/var/lib/japharsworld-yt-monitor/monitor.db`, read only) when a report or `/stats` is built.

### Telling the editor apart (Everything-is-OK#1153)

`uaDevice` in `src/server.js` classes a request by its User-Agent (the class only is stored or logged, never the string): `android` (Android, Quest, Oculus; tested first), then `editor` for a `UnityPlayer` string **without `-DWR`** in the User-Agent and in `X-Unity-Version`, then `unity` (a `UnityPlayer` string with `-DWR`: VRChat's own PC client), `other`, `none` (no User-Agent). `search_shape` and `video_report` show it as `device`. `clientKind` (src/playback.js, what the ticket answer does by client) is unchanged: the editor's tablet is still a string load.

| Client | What the service sees | Evidence |
|---|---|---|
| Unity editor 2022.3.22f1 (a bare `UnityWebRequest`) | `UnityPlayer/2022.3.22f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)`, `X-Unity-Version: 2022.3.22f1`, no `-DWR` | **observed** 2026-12-12 21:06:31Z at a local listener, from a bare `UnityWebRequest` GET by the editor's session (whether play mode was on then is not known). That the world's own string load in play mode sends the same is **inferred**: ClientSim's source (`Packages/com.vrchat.worlds/Integrations/ClientSim`) has no string-loading code, and the SDK's `VRCSDK3.dll` references `UnityWebRequest` and holds no `User-Agent` literal (not decompiled); the owed check is an editor run after the deploy, read in `ops.mjs events` (`search_shape` with `device` `editor`) |
| VRChat PC client | `UnityPlayer/6000.0.67f1-DWR (UnityWebRequest/1.0, libcurl/8.10.1-DEV)` | recorded in the code on 2026-10-30; a PC test client's own log of 2026-12-09 reads "Unity Version: 6000.0.67f1-DWR" (**observed** by the verifier, 2026-12-12). On staging e3cedd6 a PC test client's join load (21:40:08Z) and search (21:40:40Z) read `unity` (**observed** 2026-12-12, tester-joins1; the string itself is not logged). Production's 115 empty-address loads of 2026-12-11/12 all read `unity` |
| Quest | classed `unity`, **not** `android`: the Quest's string loads carry none of Android, Quest or Oculus in the User-Agent | **observed** 2026-12-12 on staging e3cedd6 (tester-joins1): a Quest 2's join load (21:36:35Z) and search (21:37:12Z) both read `unity`. The string itself is not logged, so what it holds is not known (inferred: the same `UnityPlayer/…-DWR` form as the PC's). So `device` cannot tell a Quest from a PC on string loads, and "no Quest join on production" (36 hours, 2026-12-11/12) meant only that. The `android` lines production does show (9 on 2026-12-12 03:10Z to 03:27Z) came from some other Android sender: which is not known (a phone client is a guess) |

The counts and what each now includes:

- `join`, `join_lang`: visitors' loads only; an editor load goes to `editor`/`join`.
- `search_lang`: visitors' searches only. `search` is every search, the editor's too (the Search failure rate and the per-hour panel read it); the editor's are `editor`/`search`, so visitors' searches = `search` − `editor`/`search`.
- `cc_list_lang`: visitors' only. `cc_list` is every caption list load; the editor's are `editor`/`cc_list`.
- Not split, on purpose: `play`, `play_platform`, `play_route` and the rest of the playback counts (a player's User-Agent is not `UnityPlayer`, so the string is no handle; the dashboard's "includes the owner's testing in the TEST world" note stays on them), `more` (no language, no handle worth a key), `shard` (the hourly count of rooms that were active: an editor load still marks its room), `cc_track_lang` (a track's language, not the visitor's).

**Known risk.** If VRChat ever ships a player whose string has no `-DWR`, its PC visitors would be counted as `editor`, and `join_lang` would fall to nothing for PC. It shows as `editor`/`join` rising with visitors' hours and not with our test sessions: `sum by (key) (increase(eiok_events_total{metric="editor"}[1d]))` (`node tools/prom.mjs`), or `/stats.json` `editor`. A joins panel that went quiet while `editor` kept pace with the room's visits is the sign. An old client without `-DWR` would do the same on a smaller scale. The fixtures `UnityPlayer/2022.3.22f1 (…)` in older scripts and notes (`Tools/bench-resolve.ps1`, 2026-10-19) are typed strings, not observations of either client.

**Checked before production** (2026-12-12, staging e3cedd6, tester-joins1; the lines are in the world repo's gitignored `SessionWork/2026-12-12/tester-joins1/report.md`): a PC client and a Quest both read `unity`, neither `editor`. **Still owed**, after the production deploy (the editor's play mode talks to production): one editor play-mode entry must read `editor` on its empty-address line (`node tools/ops.mjs events --event search_shape`), and `sum by (key) (increase(eiok_events_total{metric="editor"}[1h]))` must show it.

## What is deliberately not collected

- No visitor names, VRChat user IDs, instance IDs or member lists.
- No IP addresses (they stay in memory for the one-minute rate limit, as before).
- No search text, video IDs, ticket numbers, per-video viewing history or caption text.
- No per-person events: nothing records that *someone* did *something* at a time, only how many times per day.

This is enforced in code, not just by habit: every metric has a fixed key check (`METRICS` in `src/metrics.js`: a VRChat
language code, a status number, a bucket, a fixed reason list, a track-language pattern). Anything else is counted as
`other`. `test/metrics.test.js` ("privacy") sends a query, a pasted link, an IP in `X-Forwarded-For` and a deliberately
misbehaving caption backend through the real server, then scans every cell of every table for them.

The service's journal logs (`journalctl -u japharsworld-yt`) are separate and unchanged; this database adds nothing to them.

## Where it is stored

- `/var/lib/japharsworld-yt/metrics.db` (SQLite, WAL), owned by `jyt`. Written by the search service and the poller.
- `/etc/japharsworld-yt-metrics.env` (root, 0600): VRChat username, password, TOTP secret and the two session cookies
  (`VRCHAT_AUTH_COOKIE`, `VRCHAT_2FA_COOKIE`, kept current by the poller), `VRCHAT_GROUP_ID`, `METRICS_CONTACT`, `GITHUB_TOKEN`.
- `/var/lib/japharsworld-yt-metrics/state.json` (root, 0700 dir): VRChat back-off and login-failure times.
- `/etc/japharsworld-yt.env`: `METRICS_DB`, `STATS_TOKEN` (added by `deploy/metrics-setup.sh`).
- Off the host: a daily snapshot of `metrics.db` and the day's redacted events in a private S3 bucket (`metrics/backup.js`,
  claude/backup.md, Everything-is-OK#585); `/etc/japharsworld-yt-backup.env` (root, 0600) holds its write-only key.

The poller starts as root only to read and refresh the VRChat session in the root-only file, then drops to `jyt` before
it opens any database (`CapabilityBoundingSet=CAP_SETUID CAP_SETGID`, `ProtectSystem=strict`).

## VRChat rules followed

From VRChat's Creator Guidelines ("API usage") and the community docs (vrchat.community):
`User-Agent: EverythingIsOK-metrics/1.0 <METRICS_CONTACT>`; 3 requests per poll, 2 s apart, about every 15 minutes, plus
1 request about every minute for the production world's counts, neither on the clock (randomized); on `429` it stops and waits at least `Retry-After` (30 min, doubling to 6 h); the session cookie is reused,
and a login happens only when it stops working. A failed login alerts Discord (at most every 6 h) and is not retried for
6 h. It only reads public world and group data for the owner's own world and group; it never acts for another user.

## Reports

- **Daily**, off since 2026-12-27 (owner: "The daily summaries are noise I never read them"); `METRICS_DAILY_REPORT=on` in
  `/etc/japharsworld-yt-metrics.env` turns it back on. When on: the first poll after midnight America/Chicago
  (`METRICS_REPORT_HOUR`, 0; the poller runs every ~15 min), to `ALERT_WEBHOOK` via `makeAlert`:
  yesterday's VRChat visits/favorites Δ and peak occupants, searches, plays, joins, source mix and failure rate,
  latency, play routes, captions, credits spent with the run-out forecast (at the plan period's average daily spend;
  the period starts on `TUNELIO_RENEWS_DAY`, 17 here), languages seen, releases that day, Channels slots down.
- **Tunelio plan** (as it happens): a plan that changes to `trial` (lapsed: auto-renew found too little in the wallet),
  a credit refresh (renewal went through). Around the renewal day: reminders 3 days and 1 day before to check the
  wallet, and a warning the day after when no refresh was seen.
- **Weekly**, Mondays: the week to Sunday against the week before.
- **TEST world** (stats and TEST uploads) stays out of Discord. It is still polled and stored (and on `/stats`); each
  day's first pass also writes a `test_world_daily` line to the poller's journal (`journalctl -u japharsworld-yt-metrics`),
  with the daily report on or off.
- **Grafana Cloud** dashboard and alerts: claude/monitoring.md.
- By hand: `sudo node /opt/japharsworld-yt/metrics/poll.js report [--day 2026-10-18] [--weekly] [--send]`.

## Stats page

`https://yt.japharsworld.com/stats?token=$STATS_TOKEN` (or `Authorization: Bearer`): tiles, inline SVG charts (30 days;
`?days=` up to 365), the last week's breakdown, the releases (with visits/day and peak occupants for the 7 days before
and after each production upload) and the Channels table. No scripts, trackers or CDNs.
`/stats.json` is the same data; `/stats/export.csv` exports every daily table (`daily`, `gauges`, `poll_daily`, and
active instances per hour). Without `STATS_TOKEN` the routes answer 404.

## Turning it off

- Everything: `systemctl disable --now japharsworld-yt-metrics.timer`, set `METRICS_DB=` (empty) in
  `/etc/japharsworld-yt.env` and `systemctl restart japharsworld-yt`. The search service then counts nothing.
- Only VRChat: empty the `VRCHAT_*` lines in `/etc/japharsworld-yt-metrics.env` (no requests are made without them).
- Only the stats page: remove `STATS_TOKEN` and restart the service.
- Delete the data: `rm /var/lib/japharsworld-yt/metrics.db*`.
