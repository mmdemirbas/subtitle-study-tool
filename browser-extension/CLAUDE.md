# browser-extension — architecture and invariants

`README.md` is the user-facing install and feature guide. This file is the map
you need before editing `src/`. Read the root `CLAUDE.md` for commit style.

## The five content scripts, and what each owns

All five are injected into **every frame** (`all_frames: true`) and run in the
extension's isolated world. They talk to each other through globals on that
isolated `window` — never through the DOM, and never reachable from the page.

| File | Lines | Owns | Exposes |
|---|---|---|---|
| `align.js` | 1,051 | matching a subtitle's timing to the playing release | — |
| `listen.js` | 342 | hearing where the film speaks, and where the lead's lines belong on it | — |
| `content.js` | 8.9k | the video, the playback clock, the cue overlay, the CC handle, settings, keys, the frame roles, frame/fullscreen plumbing | `window.__ssoApi`, `__ssoTeardown` |
| `panel.js` | 5.8k | the control panel window (search, attach, sync, settings) | `window.__ssoPanel`, `__ssoPanelTeardown` |
| `study.js` | 3.3k | the word strips, the focus box, the deck, the lookup popup | `window.__ssoStudy`, `__ssoStudyTeardown` |

Four more entries run in the **page's** world, not the extension's, each
declared as its own `content_scripts` entry with `"world": "MAIN"` on its
site's hosts only: `sites/primevideo.js` (Prime Video and Amazon),
`sites/netflix.js`, `sites/survey.js` with `sites/streams.js` (Disney+,
tabii) and `sites/youtube.js`. They overhear the player's own answers and post
the subtitle list on the window; `content.js` listens. See *The subtitles a page
carries for itself* below before touching either end.

`content.js` is the only one that touches the `<video>`. `panel.js` and
`study.js` reach it exclusively through `window.__ssoApi`. Keep that direction:
nothing in content.js should depend on the panel's internals, only on the
`__ssoPanel` / `__ssoStudy` method surface it calls (`toggle`, `reparent`,
`rescale`, `onCue`, `claimPointerDown`, `claimPointerUp`, `saveTop`, `setEnabled`).

Re-injection is supported and expected: every file calls the previous
`__ssoXTeardown` on load so a reload leaves exactly one copy running.

## The frame model — read this before any UI change

On real streaming sites the video is usually **not** in the top frame. Measured
on `streaming-site.example` (2026-08-08):

```
top      streaming-site.example/tv/...              no video   1400x813
 └─ [0]  streaming-site.example/watch/index.html    no video   same-origin
     └─  embos.top/tv/?mid=...                THE VIDEO  cross-origin, 1136x568 at (32,120)
```

**A nested frame cannot escape its parent's stacking order.** Verified: a
`popover` element promoted to the top layer inside an iframe still loses to a
plain `position:fixed; inset:0; z-index:2147483647` div that the *parent*
document appends to `<html>` — the click goes to the parent's overlay and the
in-iframe panel never sees it. The top layer is per-document; the iframe as a
whole is one box in the parent's paint order. No z-index and no `showPopover()`
inside the frame can change that. streaming-site.example appends exactly such an iframe,
so a CC button drawn in the player's frame was visible and unpressable.

### So the frames divide the work

Each frame is one of three roles, held in `role` in `content.js`:

| Role | When | What it draws |
|---|---|---|
| `solo` | the video is in this frame, or there is no video | everything, as before |
| `video` | this frame has the film, the top frame took the controls | the cue overlay only — **no CC button** |
| `chrome` | this frame is the top one and the film is elsewhere | the CC button, the panel, toasts |

Nothing about `solo` changed, and most pages are `solo`. The split only happens
when `isPageSubject()` is true in a frame that is not the top one.

**The two frames cannot see each other**, so every word goes through the
service worker:

- The video frame reports `{type: "sso:frameRole", hasSubject}` on every change
  and **takes the answer** — `"video"` only if the top frame accepted the job.
  If it did not (no content script up there), the answer is `"solo"` and the
  player's frame keeps its own button. One button either way, and never none.
- `sso:toChrome` / `sso:toVideo` are the relay. `videoFrames` in
  `background.js` is the routing table, one entry per tab.
- The video frame pushes `sso:mirror` — its whole `status()`, the study
  settings and, only when the attached files change, the cue times. Throttled
  to 150ms while something is attached and 1s while nothing is, because that
  message is also the heartbeat and it must not keep the service worker
  resident for the life of an idle tab.
- The chrome frame's `status()` **is** that mirror, and says `mirrored: true`.
  `tabStatus()` in `daemon.js` skips mirrored frames when looking for the video
  and reports where the controls are as `chromeFrameId` — so an attach still
  goes to the film and `toggle-panel` still goes to the panel.
- Everything on `__ssoApi` that changes the film is wrapped once by the
  `FORWARDED` list and sent as `sso:call`. The receiving side checks the same
  list, so the two cannot drift. `callVideoFrame` **never rejects** — it toasts
  and resolves null, because nearly every caller is a click handler.

Three consequences worth keeping in mind:

- **Read-modify-write across the gap is a bug.** The held nudge button used to
  read the offset and send the sum; against a mirror one round trip behind,
  every repeat after the first computes from a stale number. `api.nudge` takes
  the *step*, so the addition happens where the value is. Any new relative
  control does the same.
- **`panel.js` may not reach `window.__ssoStudy` directly** — that only ever
  finds the copy in its own document. `api.studySettings()`,
  `setStudyEnabled`, `toggleStudySlot`, `toggleStudy`, `saveTopWord`.
- **`onKeyDown` goes through `__ssoApi`, not the functions behind it.** A
  keystroke lands in whichever document has focus, which on a nested player is
  usually the frame with no subtitle in it.

The arrangement heals in both directions, and both are checked:
a push refused by a top frame that no longer thinks it draws the controls
(which is what a re-injection leaves behind) clears `claimedSubject` so the
next tick claims again; and 3s of silence from the video frame drops the top
frame back to `solo`, so the button does not outlive the film.

**Still open, and now observed rather than argued:** the study surfaces and
clicking a word all need the cue text, so they stay in the video's frame and
remain behind a parent overlay on a site that paints one. `tests/frames/run.mjs`
carries it as `KNOWN GAP - a press on the study box is still taken by a
full-viewport page overlay`: a real click at the focus box's coordinates, from
the top document, with the vehicle's interceptor on — the page's counter
swallows both the pointerdown and the click.

**No user has reported it since streaming-site.example stopped painting that overlay**, so
the exposure is to the class of page rather than to that page. The check is
written as "still swallowed" deliberately: it stays green on today's behaviour
and fails the moment it changes, including when it is fixed, at which point it
gets inverted and renamed.

**Do not probe this from inside the film's frame.** `describeSurfaces()`
computes `reachable` with `document.elementsFromPoint`, which knows nothing
about a box in the PARENT document — so the frame reports itself unobstructed
while the parent takes every press. That false pass is why the original report
could establish the mechanism and never observe it. The witness is
`window.__stolen` in `tests/frames/top.html`, counting what the interceptor ate.

The cue overlay is in the video's frame too, which is right — it only has to be
seen, and a transparent interceptor does not hide it.

## The running log — read this before asking anyone to reproduce anything

`trace.js` in the worker keeps a rolling log, written as the extension is used
rather than when somebody presses a diagnostic button. It exists because two
questions kept being answered by guesswork:

- **What does that page actually look like?** Every time the control panel
  opens or closes, every frame's `sso:diagnose` is captured with it — the frame
  tree, which one holds the film, what each drew, what is covering it, which
  element has fullscreen, and whether the overlay host was built *and*
  parented. Asking for this after the fact means asking someone to reproduce
  something that has already happened, on a page whose player has often
  navigated since.
- **Which two files did the aligner refuse?** Every `autoAlign` call records
  both tracks' cue starts, their labels, languages, counts, offsets and rates,
  and the answer. Whether two subtitles can be lined up is a property of their
  cue times and nothing else, so an attempt that failed is only reproducible
  with the times that failed — and the extension already had them.
  `alignOutcome` records what the reader then did (`taken`, `undone`), which is
  the only ground truth there is about whether an answer was right.

- **Where did the reader correct the sync, and by how much?** Every by-hand
  correction writes a `sync` line: how it was made (`key`, `drag`, `typed`,
  `reset`, `command`, `snap`), where in the stream and where in the file, the
  offset before and after, the rate, and for **every** attached subtitle the cue
  under the playhead — its index, its time in its own file, how far the playhead
  was from it, and its first 90 characters. The text is what makes the record
  checkable against a copy of the file on another machine; the numbers alone
  cannot be replayed. Whether the *other* subtitle was already right at that
  moment is what separates "this file is out" from "these two disagree".

  A correction is the only ground truth this extension ever gets — a human ear
  deciding a line is late by this much, at this point in the film — and until
  2026-08-16 every one of them was thrown away by the next one. **One gesture is
  one record**: a drag calls `setOffset` on every pointermove, so the moves pass
  `note: false` and the release carries `fromMs`, the offset the gesture started
  from. Do not undo that; it also stops sixty points at one instant filling the
  drift estimator's eight-deep memory.

It also records every message shown to the reader (`said` — that is the
extension's entire error surface), every attach and detach, every keyboard or
toolbar command with the frame it addressed, every auto-attach plan, and every
error or unhandled rejection of the extension's own that reached the top of a
frame or the worker. A page's own errors are not written down: the first
month's 662 error lines were every one a page's ResizeObserver loop notice,
each naming a page the reader had open. A `perf` line goes only from a frame
with something attached, the panel open, or a split role; 12,368 of the first
14,421 came from pages with none of those, title and URL included.

**Two lines say which side was slow.** `daemonSlow` is the daemon's own: a
health check, listing or log write that took over a second. `probeLate` is the
worker's: its three-second probe came back after 4.5s, which means its timers
were not running, whatever the daemon was doing. A search's `timing` line
carries `stallMs`, the longest gap in the worker's timers while it waited.

**It goes to the daemon, and that is the third shape this took.** Both earlier
ones are worth knowing so they are not tried again:

1. *A log with a Save button.* Useless — the failures worth recording are the
   ones where nothing responds to clicks.
2. *A log that writes itself through `chrome.downloads`.* Worse. An extension
   cannot write to a directory; the only API that puts a file on disk is the
   download machinery, and it announces every file. Recording while a film
   plays meant a popup every few seconds. `setUiOptions({enabled:false})` is
   supposed to silence that and **did not** — reported, not theorised.

So `flush()` POSTs to `http://127.0.0.1:8794/log` and the daemon appends one
line of JSON per entry to `subtitle-daemon/logs/<date>.jsonl`. No files, no
popups, no ceiling but the disk. **Read that directory instead of asking anyone
to reproduce anything.** When its newest file is days old, the daemon was down
and the rest is still in the browser: `python3 tools/read-storage.py` reads it
off the profile (`--dump <file>` for the entries themselves).

With the daemon down it simply **holds** — up to 20000 entries or 400MB, which
is what `unlimitedStorage` is for — and sends it, oldest piece first, once the
daemon appears. A file is downloaded only if even that fills, or if asked
for on the report page. The buffer is emptied **only after** the entries are
somewhere else; a destination that refuses them keeps them and records
`lastError`.

**The held log is pieces, and a line touches only the last one.** It was one
array under `sso:trace`, and every line read it whole, added itself and wrote
it whole back - then, past 60 entries, started a flush that read and
stringified it again for a POST that could not land. The daemon was down from
2026-09-16 to 09-26: 4.8MB held, and Brave's storage log for the extension
showed a fresh 1.1MB table every 3 to 13 seconds while a video played. Now
`sso:traceIndex` names pieces `sso:trace:<n>` of at most 200 entries or 256KB;
a line reads and writes one piece, a flush sends one POST per piece, and a
refused POST is not retried for a minute. The first touch on an older
installation splits the old array once. `tests/worker.mjs` pins all three —
the bytes one line reads and writes with 2MB held, the POSTs thirty lines try
with the daemon gone, and the size of each POST when it comes back.

**Whether the daemon is there is shown, not only recorded.** It stopped on
2026-09-16 and nothing said so for ten days. `daemon-watch.js` keeps one
answer in `sso:daemonPresence`, fed by every look at the daemon -
`provider.daemonUp()`'s probe and the log's POST, the latest look winning -
and draws it on the toolbar icon: a red `!` badge and a tooltip while it is
gone, no badge and "daemon connected" in the tooltip while it answers. An
alarm looks again every minute while it is gone and is cleared when it
answers. The popup explains the badge, and the panel's status line carries
it as a standing message with *Check again* (op `daemonCheck`), giving way to
any passing message and coming back after. **Only an installation that has
seen the daemon answer is warned** - for a reader who never started one,
nothing listening is the ordinary state. Two details that bite: a per-tab
badge outranks the global one, so a tab's badge is reset with `null`, never
`""`; and only a panel that has been built listens to storage, because
`panel.js` runs in every frame and an `onChanged` listener hears every write.

**The switch is `settings.diagnostics`**, on by default, in the panel's *If
this page is not working* section. `trace.js` reads it, so one flag covers the
frames and the worker; `content.js` checks it too, so switching it off stops
the messages as well as what is done with them. An installation that predates
the setting reads as **on** — `!== false`, never `=== true`.

Writes go through the same `inTurn` queue the deck uses. Cue times are stored
as gaps, a third of the size, and `unpackTimes` reconstructs them exactly;
starts **and ends** are kept, because the ends are what a better aligner needs
and what `align()` is never given.

**When a bug report is about sync or about frames, read
`~/Downloads/subtitle-overlay-log/` — do not ask anyone to reproduce
anything.**

## The aligner refuses two different ways, and both matter

`align.js` answers `apply`, `offer` or `no`. **`apply` needs a high confidence
AND a pairing rate above chance** (`AUTO_MIN_COVERAGE`), because the binomial
score can clear the auto threshold on a long file with a thin excess over
chance - and when it does, the shift it carries is the wrong one. Measured on
The Americans, where the show burns English subtitles into the picture for the
Russian dialogue so the English `.srt` is silent through those scenes: a
competing peak 3.4 seconds away won and was applied silently at confidence 8.3.

The gate is one-directional by construction - it can only turn `apply` into
`offer` - so it cannot touch the boundary the file is really about, the 3.11
wrong pair against the 3.55 right one. Keep it that way. `test_align.py` runs
the real corpus and will notice.

Cross-language pairs for this series are the worst in the corpus: coverage
0.25, confidence 3.8 to 6.1, because the two subtitlers cut the dialogue into
different lines (1173 English cues against 915 Turkish, median gap between
nearest starts 505ms against a 250ms tolerance). That is content, not a defect.
Measured on S02E09, where the two files share a timeline exactly: 88 of 725
English lines are sound description (`[ Brakes hiss ]`) with no Turkish
counterpart, and 114 Turkish lines merge two English ones.

## One shift is often the wrong SHAPE of answer

`align()` returns one number, and the drift estimator returns one line. Two
releases of one episode can be neither.

Measured on The Americans S02E09 - two Turkish files carrying the same 533-line
translation re-timed for two releases, every window matching 100% of its lines:
**1.00s, 5.30s, 11.85s, 18.80s, 24.80s, 30.55s.** Six plateaus, five jumps of
four to seven seconds, at scene boundaries. The two English files for the same
episode, by different subtitlers, give the same six to within 250ms - which
makes it a property of the video releases rather than of any subtitle. S02E04
does it again in two more pairs.

`align()` alone answers that pair with one number, which is right over one
plateau and wrong over the other five. The search is not at fault and the
coverage gate is not at fault: 11.85s is the correct shift for the third act.

**`alignSteps()` is what to call, and `autoAlign` does.** Same identification,
same refusal, seeded from the same rate, plus one offset per act - and a track
carries them as `steps`, which both time conversions read. Measured over 137
pairs whose truth comes from cue text rather than from any clock: 94.6% of the
film inside 250ms against `align()`'s 86.4%, and on the 41 pairs whose truth is
a staircase the median goes from 50% of its film in the right place to 90%.

**Inverting a step plan is not the same problem as making one, and it has its
own bug.** `filmTimeMs` in `content.js` answers "which moment of this file is on
screen" and has to pick one act. Where the later act sits FURTHER ON in the
stream than the one before it the release INSERTED material, so for the length
of that insert no moment of the file is on screen at all - and answering with
the plain stream time, which is what it did, hands back a file time from inside
the next act. Its opening lines are drawn while the insert plays and drawn AGAIN
when the act properly begins. Reported as "Turkish subtitle sometimes shown
earlier and then shown just in time once again". Measured over the 26 distinct
act plans in the running log, 20 have at least one join of this shape: 51 joins,
206 seconds of film between them, the largest single one 16.1 seconds of
subtitle played twice.

The first fix HELD the clock at the join, and that was a second bug: whatever
line spanned the join stayed up for the whole insert, and a line starting
exactly on it was drawn through the insert, early. Reported on Zodiac as a
Turkish line staying on screen "for seconds, even minutes" - a theatrical-cut
file against the director's cut, five acts, inserts of 30, 16, 35 and 43
seconds, and a 3.0s line up for 46.0s. Over the 46 act plans in the running
log whose file is in the cache, 42 lines in 18 plans were held past their own
end, the worst by 43.0s. The harness check written for the first fix could not
see it: early and continuous is still one stretch on screen.

**A line belongs to the act it STARTS in, and only that act's clock draws it.**
`filmClock` returns the active act's clock and the bounds of the starts it may
draw; `linesOnScreen` applies them. Through an insert the earlier act's clock
runs on, so the line across the join ends when it would have, nothing of the
later act appears until that act begins, and once it has, a line across the
join is still judged by the earlier clock (`beforeMs`) - never by the later
one, which is what would draw it twice. Replayed over the same 46 plans: no
line held past its end, none drawn twice, and exactly the same 28 lines never
drawn and 11 shortened as before - 26 of them at cut joins, which this does not
touch, and the rest a minute or more from any join.

- **Only that direction.** Where the release CUT material the two acts overlap
  in stream time, something has to be dropped, and the later act winning is the
  right drop: the picture on screen belongs to it. Its clock goes on drawing the
  tail of a line it took over, as it always did. A version that bounded the
  starts on cut joins too dropped 18 more lines and shortened 15 more.
- **The file clock is no longer monotone**, and nothing needs it to be: at the
  end of an insert it steps back from the earlier act's clock to the later
  one's. `pauseAtLineEnd` works in stream time for that reason; held to the one
  file clock it stopped once instead of twice across a join, ten seconds after
  the line had left the screen.
- **The forward direction has the same rule.** `lineStreamSpan` ends a line at
  the earlier of its end converted by its own act and by the act it ends in -
  the clock that gets there first. Converting the two ends one at a time made a
  2.5s line across a 30s insert 32.5s long wherever a line's place in the
  stream is used: the subtitle map, the study pairing, and the line keys' search
  for silences. The panel passes the start to `api.toStreamMs(slot, end, start)`
  for the same reason.

**The property that let it ship is that it makes no pair worse**, and the first
version did not have it - it invented a second act on four pairs `align()`
already put 100% right. `bench/align/regress.mjs` is the standing gate and exits
non-zero on any pair that loses ground. Run it before touching any of the
constants in the acts section of `align.js` - and as `--before HEAD` for any
edit to `align.js` itself, which puts the working tree's aligner against the
committed one pair by pair rather than against `align()`.

**Short acts.** The pruning bar used to be 2% of the film's cues, which a
67-second act cannot reach on a long film: Zodiac's director's cut lost the act
between two inserts at 45:26 and the Turkish ran 14 seconds early there. A break
whose two levels are more than twice the tolerance apart now also earns itself
with half the cues of the shorter act it separates. One limit is left and
written beside `joinTrivial`: an act holding a single window centre (shorter
than about 90 seconds, depending on the grid) is merged before pruning sees it.
Two attempts to lift it on 2026-10-23 each lost ground on the gate.

**Before adding another gate, read `docs/reports/auto-sync-2026-08-16.md`** -
how the truth is derived, how often each shape occurs, what every method scores,
and the four wrong answers that had to be found on the way.
`bench/align/shapes.mjs` prints the shape census; `bench/align/piecewise.mjs`
re-runs the original measurement on any two cached files.

**`snapNear` in `align.js` is the piece of that which shipped.** After a map
drag - and only after a drag - the correction is moved to the median of the
nearest-neighbour differences between the two subtitles, over two minutes around
the playhead. Three things about it are load-bearing:

- **Local.** Consulting the whole file would drag a third-act correction towards
  the first act's answer, because of the staircase above.
- **A median, not a count of matches.** Counting within a tolerance cannot see
  an error smaller than that tolerance, and every error a hand makes on a 180px
  strip is inside it. Counting also fails on a real cross-language pair, where a
  quarter of the lines coincide at all.
- **The test is the spread, at 150ms.** Genuine snaps on pairs by different
  subtitlers measured 67 to 139ms of spread, so a tighter-looking limit would
  refuse most of them. Injected errors from -480 to +480ms come back to within a
  millisecond of the truth.

Not on a keyboard nudge: a fixed step that snaps somewhere else is a key that
does not do the same thing twice.

**And not on the leading subtitle**, for the reason in the next section: it is
the reference, so snapping it onto a follower would pull the reader's own aim
back toward a subtitle that is only where it is because of the lead - silently,
in the moment after they let go.

**And never more than half of the move it is steadying** (`SNAP_KEEPS` in
`content.js`). The search is a fixed point: its answer does not depend on where
the hand let go, so once a correction sits on it, every deliberate move away is
met by a move of the same size back. Reported as the drag "fighting back", and
measured over the 137 snaps that followed a drag in the running log - 76 went
against the drag, 29 gave back more than half of it, and 15 put the correction
back within 8ms of where the gesture began, five of them to the millisecond. So
the gesture's starting point travels with the request and a snap larger than
half the move is refused. A caller with no gesture behind it passes none, and
the snap stands as before.

## Line up means two different things, and which one is not a setting

`align()` answers "where does this file sit against that one". A reader whose
two subtitles agree perfectly while both are eight seconds late has no use for
that answer, and until 2026-09-02 nothing in the extension had one: the aligner
is about the pair, `snapNear` refuses the lead by design, and `proposeAnchors`
in `align.js` had been written and tested since the aligner shipped **with no
caller anywhere in `src/`**.

Read out of the running log over 241 alignments: 141 were followed by a by-hand
correction inside fifteen minutes, and of the 629 corrections that followed one,
**419 were on the leading subtitle** - the one the button had nothing to say
about.

So the card's one button carries the verb and the reference decides the object.
A follower is measured against the lead, and the aligner answers that. The lead,
and a lone subtitle that leads nothing, is measured against the **picture**, and
only an ear can answer that - so it opens the by-ear screen and they pick the
line they just heard. Where the film can be heard, the extension's own ear has
usually answered it already; see *The lead is heard, where the film can be*. It is not a mode and not a setting;
`status.leadSlot` decides, in one place, and the label says which it is.

Two things about the by-ear path are load-bearing:

- **The cue starts are converted to the video's clock before they are offered**,
  so what comes back is the DELTA to add rather than an offset computed from a
  file clock this track no longer sits on. That is what makes it right under a
  rate, a staircase, or any subtitle already corrected once - which is all of
  them. It is applied through `api.nudge`, so the addition happens where the
  value is.
- **The moment is captured when the button is pressed**, not when the reader
  chooses. They are about to read eight lines while the film runs on.

## The first subtitle leads and the rest are individuals

Asked for as "the first subtitle should be treated like master, so moving it
should move the rest, but the others should be individuals". It is a model, not
a convenience, and the model is what stops it reading as a coupling bug:

- **The lead's offset is where the FILM's dialogue is.** A reader who hears a
  line before they read it has learnt something about the film, and it is true
  of every subtitle on screen at once.
- **Each follower's offset is how that file differs from the lead.** Only it
  moves, because only it is being described.
- **Nothing is lost.** Both degrees of freedom stay reachable: the lead by `d`
  moves everything and keeps every relative offset; a follower by `d` changes
  only its relation to the lead. "The lead alone is out" is the lead by `d` and
  the follower by `-d`, which is also the honest description of that case.

`byHand` is the discriminator, and it already was. Everything the extension
works out for itself - the aligner, a remembered release timing, the drift fix -
passes `byHand: false`, and every one of those is a statement about ONE file, so
carrying it would undo the relationship it was computed to establish. The snap
is by hand and is excluded by name (`how === "snap"`). A correction heard from
the film is the one thing worked out here that carries: it passes
`byHand: false, carry: true`, because it is a statement about the film. **A new
caller of `setOffset` has to decide which kind it is**; the panel's `applyTiming` was the
one that had to be corrected when this landed, because it applies an aligner
answer and defaulted to by-hand.

The drift estimator is deliberately not told about a carried move. It learns
"this reader keeps nudging this file", and a follower that moved because the
lead did has not been nudged - counting it would measure a drift in a file
nobody corrected and then offer to stretch it.

Ordering matters when zeroing a pair: **the lead first**, because zeroing it
carries the follower. Zeroing the follower first and the lead second puts the
follower back wherever the lead happened to be.

## The lead is heard, where the film can be

`listen.js` hears the film and `content.js`'s listening section decides what to
do with it. The ear reads the spectrum of the middle of the stereo mix and of
its sides off two `AnalyserNode`s every tick, turns it into fifteen features
(`createFeatures`: band levels above their floors, how centred and how tonal
the sound is, a voice's pitch, spectral change, syllable-rate movement) and a
logistic model turns those into a speech probability. Every minute of heard
film the lead's lines are placed on that speech. Eight things are load-bearing:

- **The model is fitted, not written.** `SPEECH_MODEL` sits between
  `/* model:begin */` and `/* model:end */` and `bench/listen/train.mjs --write`
  is the only thing that should change it - fitted on the films
  `bench/listen/training.txt` names, a frame inside a line being speech and
  one a second from any line not, and a line that only describes a sound
  ("[door opens]") being neither. Held out of its own fit, each fitted film
  with dialogue scores a frame AUC of 0.80 to 0.96, and the eleven films kept
  as tests 0.83 to 0.90, where the hand-tuned rule it replaced (band above
  floor, centred, syllabic) scored 0.62 to 0.74. Fitting on the tests too
  was measured and was worse on one film, so a film added to the bench is a
  test until a refit with it is measured. A change to `createFeatures` changes what the
  numbers mean, so it needs `features.mjs` run again on every film and a refit;
  `bench/listen/README.md` says how.

- **`captureStream()`, never `createMediaElementSource`.** The second takes the
  element's sound away from the speakers. A capture is a copy, before the
  element's volume, so a muted film is heard too. Chrome refuses it for a
  video whose data is cross-origin without CORS and for one with MediaKeys
  ("Stream capture not supported with EME"), both observed; the refusal is a
  `listenEar` line with Chrome's own sentence in `reason`, and the tab's sound
  is asked for instead (next bullet). An
  `AudioContext` made in a frame that has had no gesture starts suspended, and
  the next press or key in that frame resumes it (`state` lines). The ear is
  opened on the film's own frame, which is where `state.video` is. **A capture
  outlives its element's source, and its audio track does not**: when a page
  gives the element a new `src` - the catalogue app on every seek, resume and
  next film - Chrome adds a new audio track to the captured stream and leaves
  the old one in it, still `live` and silent. A source node keeps the track it
  was made with, so `hearStream` follows the last one added and stops the old
  (`listenEar` line `followed`). Without that the ear heard silence for the
  rest of an evening on the Matrix films, 2026-10-25, and `tests/frames`
  checks it with a real `src` swap.
- **Where the element refuses, the tab is heard - after a press.**
  `src/tab-ear.js` in the worker asks `chrome.tabCapture.getMediaStreamId`,
  which Chrome answers only for a tab the reader has invoked the extension on
  (toolbar button, popup, any shortcut; "Extension has not been invoked for
  the current page" otherwise), and `src/offscreen.html` turns the id into
  the tab's sound and sends speech probabilities stamped with the wall time
  to the film's frame, ten at a time. The windows are cut on the audio
  thread (`src/ear-tap.js`, an AudioWorklet) and read by `analyserDb`, which
  a harness case holds to an AnalyserNode's own reading - not by the
  analysers on a timer, because a hidden document's 50ms timer fired 4 to
  126ms apart and the frames suite heard 55% of the film through it; on the
  audio clock they are 49.8ms apart at the median, never more than 55.6, and
  none is missed. The
  timer is left only for a context with no worklet (`cadence` in the status
  and the `tab-open` line says which ran). The frame puts each on the film's
  clock through the wall time of its own ticks (`hearTab`), less
  `TAB_EAR_LATE_MS`: the capture measured 45 to 80ms behind the element's
  copy, and in two runs of eight 35 to 40ms ahead of it - the capture's own
  spread, since a stamp taken on arrival and one taken at the render agree
  to 5ms. Nothing is remembered in the worker: a
  refused frame says `tabEar: "wanted"` in its status and an invocation
  (`runCommand`, `sso:invoked` from the popup) reads that. Chrome takes a
  captured tab off the speakers, so the offscreen document plays it back -
  not yet heard by anyone, because no test here may make a sound; the first
  report of a film going silent after the press is this. One tab at a time;
  a top-frame navigation gives the tab its sound back. `tests/frames/run.mjs`
  runs the whole path under `--disable-audio-output`, never `--mute-audio`,
  which zeroes a tab capture.
- **Applied only when independent stretches agree**: the last two one-minute
  blocks each within 200ms of the answer over the last six. One stretch is wrong often
  enough - a song, rain - and the margin over the next-best shift does not
  separate right from wrong. Below 400ms nothing moves, because some files are
  timed about 350ms off their speech by their subtitler and moving them is the
  extension making a right file slightly wrong. **And a stretch that heard less
  than a second of speech has no answer** (`bestShift`): over silence every
  shift scores the same, the largest of equal scores is the first searched,
  -60.6 seconds once refined, and every silent block gives that same answer,
  so they agree. That was applied seven times on 2026-10-25, to both
  subtitles at once since a heard correction carries. Over the 21 bench films
  the guard changes no table at all.
- **Lines are placed by their first part, then refined by the whole.** A line
  stays up after its speech has ended, and over its whole length that pulls the
  answer early. `bench/listen/blocks.mjs` measures the two.
- **The reader outranks it.** After a by-hand move of the lead only a jump of
  two seconds is applied (an insert, a cut, an advert the clock missed). Undo
  on the toast, or a hand that takes back half of a heard correction within
  five minutes, stops it for that file. A subtitle the page carries is never
  listened to - it is timed to the picture by construction.
- **What is heard belongs to the film, not to the subtitle.** The hearing is
  kept across a change of file and started again only for a new programme or
  a new advert drift, which moves every later line; a subtitle arriving on a
  film already heard is placed on what was heard before it came, at once.
  The automatic attach takes one file off before it puts the next up, and
  until this a swap cost the reader two more minutes.
- **It is a frame that has been judged, or nothing.** The syllable feature reads
  the last six frames, so the first five after any jump - a seek, a stall, a
  hidden tab's once-a-second tick - are not stored at all. Stored as silence,
  a hidden tab would record the whole film as quiet. Paused, seeking, in an
  advert, hidden, or at a speed outside 0.7-1.5, nothing is heard; it has been
  measured at 1x only.

A heard correction goes through `setOffset(..., { byHand: false, carry: true,
how: "heard" })`: it carries the followers, is not remembered as the release's
timing (the next episode will be heard), and is not a correction to the drift
estimator. A heard rate is `setRate` and `setOffset` on every attached
subtitle, both `byHand: false`, and Undo puts back each one's rate, offset and
acts. Every block writes a `listen` line (each block's answer, the answer over
the recent four, whether they agreed, the drift fit) and every applied
correction a `listenApplied` (`kind: "rate"` for a rate), so whether it was right on a film nobody here
has can be read out of the running log: a `listenApplied` followed by
`listenUndone` or `listenOverruled` is a wrong one.

**A drift is a rate, and the ear measures it in two ways.** A subtitle from a
release 0.1% slower moves 60ms a minute against the film, so no constant stays
right; one made for 25 frames against 23.976 moves 2.5 seconds a minute, so no
two blocks even agree. The first is a line through the last half hour of
blocks (`driftOf`: at least eight blocks on it, twenty minutes apart, more
drift across them than 800ms, and more of them on the line than on a
constant). The second is each framerate conversion in `align.js`'s `RATES`,
tried only when the constant rule has failed and the blocks' own answers
already slope towards that conversion, and taken only when each of the last
four two-minute stretches agrees under it - two minutes whatever the block,
because one-minute blocks found five of nine 25-frame subtitles where these
find seven. Without those two conditions it stretched 5 of
159 subtitles that were right, one by 18 seconds. Either answer is applied by
`retiming`, which maps every stream position through the same line - the
lead's rate and offset, and every follower's rate, offset and act offsets,
because a follower lined up against the lead stops agreeing with it otherwise
- and snaps a fitted rate onto a named conversion within 0.03%. `bench/listen/`
has what it does on a slow subtitle, a framerate conversion and a pair from two
releases.

## The subtitles a page carries for itself

A streaming player is handed every language a title has, as files timed to its
own picture. Those files answer by construction the two questions the rest of
this extension spends its effort on - which episode is this, and where do the
lines sit against the film - so where they can be had they come first, and the
OpenSubtitles search is for what the page does not carry.

**How the list is had, and why from the page's world.** On Prime Video the
player POSTs `.../GetVodPlaybackResources?...&titleId=...` when playback starts,
and the answer carries `timedTextUrls.result.subtitleUrls` - one entry per
language with a signed URL to a TTML file - beside `forcedNarratives`. The list
is in a response BODY. Resource timing sees the URL and not the body; the
worker's `webRequest` sees request bodies and not response bodies; nothing in
the isolated world can read what the page's `fetch` returned. So
`src/sites/primevideo.js` runs as `"world": "MAIN"` at `document_start`, wraps
`fetch` and `XMLHttpRequest.prototype.open`, clones the answer, and posts
`{ source: "sso-ear", type: "tracks", titleId, tracks, shape }` on the
window. The player's own copy is untouched. `content.js` loads at idle and may
have missed it, so it posts `{ type: "ask" }` once its listener is up and the
page world answers with the latest.

**The other ears speak the same message and differ in where the list goes
by.** Each track carries `language, url, type, displayName, forced, format,
keys`, and `format` is what `src/subtitles/page.js` reads the file by: `ttml`
(Prime, Netflix), `vtt` (YouTube), `srt`, `hls-vtt` for a playlist of segments
(Disney+), or `dash` with `dash.representation` naming the text track in the
MPD (tabii). `src/sites/youtube.js` reads the player response - inlined as
`ytInitialPlayerResponse` on the first page, fetched as `/youtubei/v1/player`
on every navigation after - for `captions.playerCaptionsTracklistRenderer.
captionTracks`, and asks each `baseUrl` for `fmt=vtt`. A `baseUrl` with
`exp=xpe` answers 200 and nothing unless the request carries the player's
proof-of-origin token (`pot`, `potc=1`, `c=WEB`, made by BotGuard in the
page), so the ear overhears the player's own `/api/timedtext` requests, takes
the three parameters off the first that has them, and posts every track's
URL with them on. Without one the file comes back empty, and the worker then
asks the player once to show captions (`sso:primeCaptions` naming the video,
`prime` in the ear): toggled on until the player's request goes by and off
again, the caption box hidden and the viewer's stored choice put back. Three
things about it were each a defect once. It is **per video**: the worker
names the video whose file was empty, a list that has moved on is not primed
for the last one, and a prime out for one video is not the answer for the
next. Captions **already on** with no token heard - an extension installed
under an open tab - are not switched: `setOption("captions", "reload", true)`
makes the player ask again and changes nothing the viewer set. And a press of
the caption key or button **while it runs** is the viewer's, and is left as it
was made: no toggle after it, and the stored choice is the one it wrote. It
was once read as a wish for captions and switched them back on - but the
caption button shows captions on during the prime (only the box is hidden), so
a viewer who keeps them off presses it to turn them OFF, and the old reading
kept them on for the next video too. Each prime writes a `primeCaptions` line
(`viewer`, `endedOn`, `reloaded`). Only an
`/api/timedtext` file is primed for; an empty file from any other site asks
no player for anything. Only when that fails does
`page.js`'s "turn the player's own captions on once" reach the reader. `src/sites/netflix.js` wraps `JSON.parse`, because the manifest arrives
inside an MSL envelope and is decrypted by the player before it is parsed -
no fetch wrap sees it. A manifest is recognised by `result.movieId` beside
`result.timedtexttracks` (older `textTracks`); a track's file is
`ttDownloadables[format].downloadUrls` (an object) or `.urls[].url`, and
`dfxp-ls-sdh` / `imsc1.1` are TTML in the player's default request, where
`webvtt-lssdh-ios8` is not. The player prefetches the next episode's
manifest, so every one is kept by `movieId` and the one posted is for the id
on `[data-videoid]` or in `/watch/<id>`, checked once a second. Nothing
rewrites the player's request. `src/sites/streams.js` (Disney+, tabii) wraps
XHR and fetch for `.m3u8`, `.mpd` and tabii's `/apigateway/` answers: an HLS master's
`#EXT-X-MEDIA:TYPE=SUBTITLES` lines carry `NAME`, `LANGUAGE`, `FORCED`,
`CHARACTERISTICS` and the `URI` of a playlist of WebVTT segments, resolved
against the master; a DASH MPD's text AdaptationSets are named by `lang`,
`Role` and mime type and the worker reads the MPD again through
`src/subtitles/dash.js` (BaseURL files, SegmentTemplate with `$Number$` or a
timeline, SegmentList; `stpp` segments have their TTML document taken out of
the bytes, `wvtt` is refused by name); an API answer is walked for objects
with a `.vtt`/`.srt`/`.ttml` URL beside a language. `page.js` fetches
segments six at a time and `joinSegments` drops a cue written into both
segments it spans. Each post says which shape it came from - `m3u8`, `mpd`,
`api` - which is what the first tabii playback's log line will say.

**The standard way needs no ear, and is read on every site.** `<track>`
elements under the subject `<video>` and the TextTrack API
(`video.textTracks`, with cues) are HTML's own way for a page to carry
subtitles, and the document is shared with the isolated world - so
`scanDomSubtitles()` in `content.js` reads both from the tick, once a second,
diffed on a key. Asked for as "a standard protocol ... so it would extend to
other third party web players", with the local catalogue app first: its
player already writes a `<track kind="subtitles" src="/subtitle?path=...">`
per sidecar and embedded subtitle, and nothing on its side changed. Three
things are load-bearing. **Only the subject video's tracks** - a preview's
are the preview's. **A `<track>` is fetched by its URL whatever its `mode`**
(format from the extension, `auto` when there is none and `page.js` sniffs
the first bytes), so the reader need not turn the page's captions on; a
text track with no element behind it, or behind a `blob:` URL, is read off
its cues once it has some. **These cues are on the element's clock**, as the
standard says, and `ownTracks({ withUrls: true })` sends `shiftMs` - the
page's `data-sso-time-offset` at the moment the worker fetches - which
`readPageTrack` adds to every cue; an ear's list is on the title's clock and
carries none. The two lists are merged for everything that asks, the ear's
first (`ownTracks`), and `normaliseTracks` gives a second track of the same
language and kind a numbered id rather than the same one. The ear used to
read `<track>` and text tracks too; that was two copies of one reading and
the copy in this world is the one that runs everywhere.

**`src/sites/survey.js` is how a player nobody here can watch gets learned.**
It runs beside `streams.js` and writes the SHAPE of everything the player does
- every fetch and XHR as method, URL with ids and query values taken out
(`/watch/{n}?token,lang`), header names, status, content type, size, and a
digest of the body (a JSON answer's key paths with each value's kind, a
playlist's tags and `EXT-X-MEDIA` attributes, a manifest's adaptation sets, a
subtitle file's cue count); each `<video>`'s src scheme, text tracks and
`<track>` children; the player libraries on `window`; the DRM key systems
asked for; elements whose class or id says subtitle - one entry per shape
with a count, batched every 5 s, capped at 400 shapes, posted as
`{ type: "survey" }` and written by `content.js` as a `survey` line in the
running log. **To learn a player from a playback the reader did alone:**
`jq -c 'select(.kind=="survey")' subtitle-daemon/logs/<date>.jsonl` and read
the `entries` whose `digest.paths` name `subtitle`/`lang`/`url(...)`, the
`mpd`/`m3u8` digests, and `page.videos[].textTracks`. Values never travel:
the harness case "the survey writes the shape of what the page fetched, and
none of the values" plants a token in a query, a header and a body and
asserts none of them reach the trace.

**Evidence, as of 2026-09-12.** The request path, the response path and the
plain `fetch(url)` with no credentials were first read in the source of the
"Amazon Prime Video - Subtitle Downloader" userscript (greasyfork 562565,
v1.0.0), and then observed on one live playback the same day: the answer's top
level carries `timedTextUrls` beside `playbackData`, `vodPlaylistedPlaybackUrls`,
`trickplayUrls`, `vodXrayMetadata`; each track carries `displayName`,
`format`, `languageCode`, `subtype`, `trackGroupId`, `type`, `url`; that
episode had 37 tracks, English only as "English [CC]" (which `trackKind` reads
from the display name), Turkish as "Türkçe"; language codes are `xx-yy`
lowercase (`en-us`, `es-419`, `zh-hans`); the CDN is
`cf-timedtext.aux.pv-cdn.net` and served both files to the worker with no
cookie, 104,201 bytes / 1013 cues and 78,159 bytes / 803 cues, HTTP 200; the
pair attached automatically and played in sync. The ear is also `run` in the
harness against `tests/fixtures/prime/GetVodPlaybackResources.json`, by fetch
and by XHR in both response types. **Every later playback still writes the
same two lines** - `pageSubtitles` with languages, kinds, hosts, key names and
the answer's top-level names, `pageFetch` with the HTTP status and cue count -
so a change on Amazon's side is read out of the log rather than reproduced. A
`pageSubtitles` line with empty `tracks` and a `shape` without `timedTextUrls`
means the list moved; no line at all with the player playing means the
request bypassed the hook (a worker, or a fetch captured before
`document_start` - check `performance.getEntriesByType("resource")` for the
URL). The zihin node
`media-playback/systems/primevideo/findings/prime-video-hands-its-player-every-subtitle-as-signed-ttml.md`
carries the evidence table. **YouTube's list is `run`, its token `src`**: the
response shape and `exp=xpe` were observed on a public video from a sandbox on
2026-09-12, where `fmt=vtt` answered 200 and 0 bytes; the token's meaning is
yt-dlp's `youtube/_video.py` (`requires_pot` on `exp` in `xpe`/`xpv`, params
`pot`, `potc`, `c`), read directly the same day. Whether the worker's fetch
with the page's token gets the file is what the first playback's `pageFetch`
line will say (a `bytes: 0` with `pot` in the `pageSubtitles` shape means the
token is bound to something the worker's request lacks). **Netflix and
Disney+ are `src` tier**: read in Subadub (github rsimmons/subadub) and
"Netflix - subtitle downloader" (greasyfork 26654) for the one, "Disney+
Subtitles Downloader Improved" (github Sen-Elsecaller, v2.16) for the other,
all on 2026-09-12, and run in the harness against
`tests/fixtures/netflix/manifest.json` and
`tests/fixtures/disneyplus/master.m3u8`. Neither has been observed on a live
playback yet, and nobody here has an account to observe one. **tabii is
`run`**, from the survey of one playback on 2026-09-12 (Proxima, then a
Turkish film): the player is Shaka over MSE with Widevine
(`apigateway/drm/v1/wv`); the manifest is DASH, `GET eu1.tabii.com/apigateway/
pbr/v1/media/{n}/{n}.mpd?bandwidth,height,subtitleType,width`, 6.7 KB,
`application/dash+xml`, no Authorization header; video and audio sets are
`SegmentBase+BaseURL` and protected, and the subtitle is one AdaptationSet
with `mimeType="text/vtt" lang="tr" label=...` and a `Representation` whose
`BaseURL` is one whole WebVTT file, unprotected. The worker's second fetch of
the MPD and of that file worked without any header: `pageFetch` 1134 cues,
attached and in sync. The catalog answer (`catalog/v1/show/{n}`) names the
subtitles under `data.localization.subtitles[]` without URLs. A Turkish film
had no text set at all, and its video no text track. The first playback writes the same `pageSubtitles` and `pageFetch` lines; a Netflix line
with `formats` naming only `simplesdh` and `nflx-cmisc` means the TTML formats
left the default request, and the answer is the request rewrite both scripts
do (`profiles.unshift(...)` in a `JSON.stringify` wrap), deliberately not done
here. A `pageFetch` with `failed` equal to `segments` means the CDN wants
something the worker's plain GET did not send. A tabii `pageFetch` refusing
"WebVTT inside MP4" means the one shape `dash.js` does not read yet.

**Three things are load-bearing.**

- **The URLs are signed and travel exactly once.** `status().own` is the list
  WITHOUT them, for the panel and the mirror; `sso:pageSubtitles` is the list
  with them, answered to the worker at the moment it fetches. The trace gets
  languages, kinds, hostnames and key names. Nothing writes a URL to storage
  or to the log; the harness case checks that `status()` carries no token.
- **A list is the page's only while the programme is the programme it was
  posted for.** Reported on tabii, 2026-09-13: Proxima was watched, closed,
  another film opened through the site's own navigation - no reload, so
  `content.js` and the ear lived on with Proxima's list, and the next film's
  automatic attach found "a subtitle the page carries" and put Proxima's 1134
  lines under it (the log: `autoAttach` on `/tr/browse/...?dt=435499` with
  `plan.best = page:163498:tr:subtitle`). Not a tabii thing: any single-page
  player does it, and the local catalogue app swaps the stream without
  moving the URL at all. So `dropOwn(reason)` runs on either sign of a new
  programme - `ownStillHere()` when the path or query differ from
  `pageSubtitles.where` (caught before the new video exists, which is when
  the browse page ran its attach), and `noticeProgrammeChange()` when the
  programme mark changes, before the worker hears of it (the same signal
  that takes the last episode's subtitles off; not on a page's first mark).
  Both trace `dropped: "navigation" | "programme"` and ask the ears again; an
  ear answers an ask only for the path it heard the list on, or one heard in
  the last half minute (a player that fetches the next title's list just
  before the site changes the URL, or before the mark catches up). Two
  harness cases are the regression tests: "...when the site navigates
  without a reload" and "...when the programme changes and the URL does
  not".
- **A page track is a search result with a string id**, `page:<titleId>:<code>:<kind>`,
  and `isPageFile` in `daemon.js` is the one test. `pageResults` ranks them in
  the search's own shape - `identified`, `match_score: 1`, `cached` because it
  costs no download - so `pickBest`, `pickSecondLanguage`, `attachOne`, the
  panel's rows and the fetch path need no second code. `attachOne` and the
  worker's `fetch` op route on the id to `fetchPageSubtitle`, which asks the
  frame for the URL, fetches it from the worker (host permissions, no CORS),
  and reads it through `parseTtml` into the cues `parseSrt` makes.
- **A translation is a page track too.** YouTube's player response names the
  languages it translates captions into (`translationLanguages`) and marks
  each track `isTranslatable`; the ear posts both, and `translatedTracks` in
  `content.js` adds `page:<titleId>:<language>:translated` for a wanted
  language the video has no track in, the source track's URL with `tlang`.
  Wanted languages are the settings list, the ones last watched in and
  whatever the worker asks `sso:pageSubtitles` about. It ranks below every
  real track. `run` since 2026-12-22: in the running log from 11-30 to 12-21,
  78 translated files were fetched with the video's token and every one had
  lines (a headless signed-out browser gets empty files even for the player,
  so it cannot be checked there). YouTube answers 429 to translations it is
  limiting.
- **No automatic search on sites of their users' own videos**
  (`USER_VIDEO_HOSTS` in `background.js`), or on pages this computer serves
  (`LOOPBACK_HOSTS`), unless the page states a film or an episode. From the log of 2026-11-11 to 11-28: 110 "could not find the other
  language" messages on YouTube alone, for reviews and talks. A press still
  searches, and "Looking for subtitles…" is said only when something is about
  to be searched.
- **Page first, and the refusals still apply to the half the page does not
  cover.** `planAutoAttach`: every preferred language on the page means no
  search at all; the first language only means the page's for it and
  `planFor`'s search for the second, with the second refused for exactly the
  reasons an attach would be - a `too-weak` or `unknown-episode` answer becomes
  `secondReason`, said as "Only EN: for the other language, ...". `warmNext`
  declines while a page track is attached, because the next episode's list
  cannot be had before it plays and a download warmed now would lose to it.
- **A trailer is a programme to the frame and not to the plan.** Prime Video
  plays one in the hero of every detail page and of the storefront, large and
  long enough to pass `pickVideo`, so each is a programme mark and each was
  an automatic run: read out of the log on 2026-09-13, three plans in thirty
  seconds of browsing, two of them searched and attached from OpenSubtitles
  (a download each, for ninety seconds of trailer), and six "No video playing
  on this page" toasts to a reader who had pressed nothing, for trailers
  that had ended before their plan was made. So an automatic run
  (`automatic: true`, from `onProgrammeChange` only) under
  `SHORT_PROGRAMME_S` uses what the page carries and searches for nothing,
  says no "Looking for subtitles…", and a run that finds no video says so in
  the log rather than on screen (`noVideo`). The shortcut and the toolbar are
  questions and keep both the search and the answer. `status.seconds` is what
  the worker decides on - `believedSeconds()`: what the page states first,
  the element's own only while it has never been seen to grow, null
  otherwise. Measured on the catalogue app 2026-09-14: the programme was
  announced the moment a minute of the stream had arrived, `filmSeconds()`
  said 65, and a two-hour film was judged short - and the mark never moves
  again, so a wrong "short" costs the film's whole search. Which is why a
  short verdict is provisional as well: the frame remembers the length it
  told, and when that grows past the bar or stops being believable it tells
  the worker once more with `again: "grew"`, which is the one thing that
  gets a mark past `handledProgramme`.
- **What a site does to every programme is said once a session.** YouTube
  answers a caption request without the player's token with an empty file,
  and a reader who keeps the player's captions off was told so on nearly
  every video - 134 times between 2026-09-15 and 2026-10-24, and for 118 of
  them the page's list had no token before the message or in the two
  minutes after. An automatic run says such a failure (`sameForSite` on the
  fetch's answer) and a short programme's unsearched second language once a
  browser session per site (`firstThisSession`, in `chrome.storage.session`
  because the worker sleeps between videos) and traces `toldThisSession`
  after. A press always says it. The other 14 were asked for WITH the token
  and still came back empty; those are told apart ("even with the player's
  own token"), said every time, and why YouTube refuses them is open - the
  zihin node on YouTube's proof-of-origin token carries the counts.

  **What the log says about those, and what it cannot** (read on
  2026-11-30). 59 files came back empty with a token on the request, 55 of
  them automatic captions; the message's own wording is exact about that.
  Asked for again 2 to 64 seconds later the same file was empty 16 times in
  16, a file that had come was empty on a later ask 3 times, and they gather
  by day (8 of 8 came on 10-30, 0 of 8 on 11-05 and on 11-11, 4 of 23 on
  11-27). That is what the token of ANOTHER video looks like, and until
  2026-11-28 that is what a request often carried: the token was the page's,
  replaced only when a player made a caption request, so a video watched with
  captions off went out with the token of the last one watched with them on.
  The log cannot tell those from YouTube refusing a video's own token.
  Nothing said whose token a request carried, and the `pot` mark on a
  `pageSubtitles` line is written when a list is first SEEN, not when a
  token arrives - so it says `no-pot` for a first video that was fetched with
  one, and `pot` for every later video of the page. This was read wrongly
  twice, on 11-29 and on 11-30, as YouTube refusing a valid token three times
  in four. **Settled on 2026-12-22, by run:** from 11-30 to 12-21, with the
  token the video's own, every file asked for with it came - automatic 155,
  hand-written 28, translated 78 - and every one asked for without it was
  empty (246). The 59 were another video's token.
  Three things are there to say: `pageFetch` carries `token` (yes or no,
  YouTube's files only); `playerCaptions` is the player's own caption request
  (status, size, how it was made, the names of its parameters, no values);
  and `node tools/measure-youtube-captions.mjs` sets them side by side. An
  empty file with `token: true` beside a player that was served means the
  worker's request lacks something, and `names` says what; both empty means
  YouTube was serving nobody. Read that before changing the fetch.

**`inject()` re-injects the ears too.** The content scripts go into every
frame from `content_scripts[0]`; every further entry with `world: "MAIN"` goes
into the top frame of a tab whose URL its `matches` fit (`matchesPattern`,
the subset of the match-pattern grammar the manifest uses). A Prime Video tab
left open across an update therefore hears the next episode's playback
answer without a reload; the current one, already played, is gone either
way. Each ear guards its own double injection, and every ear answers an
`ask` - the harness, which loads all of them, has to pick the answer it wants.

`parseTtml` in `src/subtitles/ttml.js` is a regex reader, because the worker
has no `DOMParser`. Absolute `begin`/`end` on `<p>`, `dur` as a fallback, the
spec's clock, offset, frame and tick spellings, `<br/>` to a newline, `<span>`
styles by attribute or by a head style's id to `<i>`/`<b>`, other tags
dropped, entities decoded, whitespace collapsed as `xml:space="default"` says.
Times are absolute on the title's clock - which is the point: nothing to line
up. A cue with no letter or digit is dropped, by the same `READABLE` rule the
SRT reader exports. `parseVtt` in `src/subtitles/vtt.js` is its WebVTT twin -
blocks split on blank lines, a timing regex, `<i>`/`<b>` kept and `<c>`/`<v>`
dropped around their text, the `X-TIMESTAMP-MAP` an HLS segment carries
ignored because the stamps are already on the title's clock - beside
`segmentUrls`, the HLS media-playlist reader (the master playlist is read in
the page's world by the streams ear, which cannot import).

## What the reader chose comes back, and a run gives way to it

Reported on The Matrix on the catalogue app, 2026-10-24, as four bugs at
once, and the running log showed each: on every reload the plan put up the
page's English and a Turkish file named
"The.Matrix.Revolutions.2003.REMASTERED..." that OpenSubtitles files under
The Matrix (1999); the reader put the same Turkish file back by hand 13
times that day, and the plan put the Revolutions one up 14; a run started
at 11:56:31 landed at 11:57:14, a second after the reader had chosen, and
replaced the choice - three times, because each press of the shortcut while
it waited had started another run. Four rules came out
of it, each with a worker case and a harness case that fail on the old code:

- **A release that names another film is ranked last** (`namesAnotherFilm`
  in `daemon.js`). A year more than one off the film's, or - with no year - a
  scene name that starts with the film's title and goes on with more words.
  Not for a series, whose releases carry the show's first year. Over the 50
  results the search gave for tt0133093 it flags exactly the two Revolutions
  files. The pick is refused only when nothing else is left in that language.
- **A choice made by hand is what the next playing gets** (`CHOSEN_KEY` in
  `background.js`). `attach` reports every attach as `sso:attached` with
  `byHand`; the worker keys by-hand choices by `programmeKey` - the IMDb id, or
  title with year, plus season and episode - and `planAutoAttach` starts from
  them, with no search when every language has one. A page track is used only
  while the page still offers it; a download needs only its id.
- **A run gives way to the reader.** Every attach and detach a run sends
  carries `automatic: { startedAt }`, wall time; `attach` refuses it for a slot
  filled by hand since, or after a programme change since (`chosenAt`,
  `programme.changedAt`), and `detach` leaves such a slot. One run per tab
  (`autoRuns`): a press while one works says "Still looking".
- **Hidden by hand is the site switched off** (`shownByHand` in
  `background.js`). The find-or-toggle shortcut, the hide shortcut, the popup
  and the in-page key all come through it: hidden sets the site's
  `sso:autoSites` entry to `false`, shown sets it back to `true`, and the
  message says so only when the switch moved. It used to hide them for the
  programme on screen only, and `attach()` shows what it attaches, so the
  next video's automatic run put them back - on YouTube 78 hides and 4 shows
  by the shortcut from 2026-11-30 to 12-21, reported as "I turn them off, and
  on the next video they are on again". On a site that is off, a programme
  change takes off subtitles that are hidden, since nothing is coming in
  their place and the next press of the shortcut would otherwise show the
  last video's lines; subtitles on screen there were put up by hand and
  stay. The shortcut pressed with nothing attached on such a site switches it
  back on as it searches.
- **Both files are fetched at once**, the lead goes up first when both are
  in hand and holds the other back `LEAD_FIRST_MS` at most. A page's own file
  arriving after a download is never moved: the download is lined up against
  it instead (`fromPage` in `attach`).

The forty seconds themselves were the catalogue app extracting its embedded
track with ffmpeg on every request; it keeps them now (movies c3d4227).

**The page's own file follows the page.** The catalogue app writes a new
`<track>` for every stream it starts, cut to where that stream begins - 1163
English lines on the first play, 790 after the last reload - and the copy
attached was whichever cut was current when it was fetched. `refreshPageTracks`
reads an attached page track again when its URL or shift changes and swaps the
lines in place, offset and all; the lines of the earlier cut that a later one
dropped are kept when the two copies agree word for word where both have lines
(`withEarlierLines`), and a copy that agrees nowhere replaces the old one whole.

## A subtitle being made is one subtitle, attached under its final id

The daemon makes a whole-file translation as a job (`translate_jobs.py`; the
daemon's README has the endpoints); this side follows it. Four things about
the follower in `content.js` are load-bearing:

- **The generated id is known before the first line exists**, because the
  daemon derives it from the source and the language (`generated_file_id`,
  above 9e13). The first partial attach therefore goes through `attach()`
  under that id - so `loadOffset`, the study prefetch, the card and the
  timing memory all see one file - and every later poll swaps `track.cues` in
  place through `putTranslated` rather than attaching again. `attach()` resets
  the corrections, re-arranges the boxes and re-reads the offset; a subtitle
  that has grown by forty lines has changed none of that.
- **The lines not yet translated are left out of the track.** The daemon's
  file carries the source's text for them, which is the right file to keep
  and the wrong one to show: a Turkish box saying the English line again is
  a second copy of what is on screen, and study's rail, card and lookups
  read it as the translation. Reported as "show only the completed
  sentences, not the copies of the English one". `putTranslated` drops the
  `pending_indexes` the daemon names and keeps their spans on
  `track.pending`, which the map draws in the pending ink; a cue with
  nothing to read is not a cue (see the section of that name). The lines
  the model was asked for and could not do are not pending - they stay, in
  the source language, as the honest failure the counts describe.
  `translationLabel` carries the percentage while it is being made, what a
  queued job is waiting for, and the model's name once it is done.
- **The poll is the extension's only claim on the job.** `TRANSLATE_POLL_MS`
  without the cues, then once more with them only when `done` moved. A daemon
  that stops answering slows the poll and keeps it; the job survives the
  restart, so the follower must too. A reload of the page loses the thread,
  and `pickUpTranslation` finds it again on the next attach: by the source's
  id, or by the episode - the daemon keeps the page context in the job's
  meta, and `sameEpisode` reads it back against this tab's. The 09-14 reload
  swapped the source (the download for the page's own track), so the ids
  did not meet and the reader made a second job for the same episode; the
  daemon now folds those into one, and the Find screen offers this
  episode's job before offering to make one. A job that is followed while
  queued is asked for again on the way in, which moves it to the front.
- **Nothing runs until the reader has said so, and the search is asked first.**
  Three triggers, one confirmation each: the Find screen's block (`renderMake`
  in `panel.js`) turns the offer into the terms on the first press and starts
  on the second; the study toast (`offerTranslation`, called from
  `sayWhatStudyIsDoing`) has one button that is the confirmation. Both ask the
  search whether the language exists before offering to make it - a
  translation of a film somebody has already subtitled is the poorer file,
  slower. `isGeneratedFile` keeps a made file from being the source of
  another. The language is proposed, not fixed: the block carries a box of
  the daemon's languages (`GET /translate` names them) with the proposal
  selected, and the pick is forgotten each time the screen opens.
- **Origin is an ink.** `originOf` in `panel.js` reads it off the file id -
  `page:` strings are the page's own, numbers above 9e13 are made here, the
  rest are downloads - and the card's language pill and the strip under it
  wear the same one (`--sso-origin-*` in `panel.css`). Asked for as
  "different colors" for the three kinds.

`status().translation` is the whole of what the panel reads, and `renderMake`
is rebuilt only when what it would say changes, because `refresh` runs on
every status tick. Generated rows come back from the daemon's search with
`generated: true` and are chipped "made here"; the daemon ranks them as
identified with a full score, which is deliberate and written down in
`_add_generated`.

## The search pipeline exists twice, and the copy that runs is the quiet one

`subtitle-daemon/` and `src/subtitles/` are the same pipeline in two languages.
The daemon answers when it is running; **when it is not — which is the ordinary
case — `src/subtitles/local.js` does, and that is the code the reader is
actually using.** Check `lsof -i :8794` before believing a daemon-side fix
reached anything.

A change to search, title parsing, matching or ranking has **four** places to
land: `subtitle_daemon/*.py`, its tests, `src/subtitles/*.js`, and whichever
extension module consumes it. A fix that reached the first three and missed
`local.js` left a reported bug alive for five days with 300+ tests green.

Two guards exist now and both must be kept honest:

- `test_js_parity.py` diffs the two implementations over shared input. It
  compares `titles.resolve` (the whole search resolution), **not just
  `titles.guess`** — the two sides agreed about parsing and disagreed about
  whether to parse a typed query at all, which parity on `guess` could never
  see. When you add a rule, add it to the compared surface.
- `tests/fallback.html` exercises `local.js` end to end. If you fix something in
  the daemon, ask what the same input does there.
- `tests/options.html` mounts the real settings page over a stubbed worker with
  273 subtitles in the store, and asserts that the page keeps its shape as the
  lists grow - four times the rows must not move the card's own buttons. Add a
  list to that page and it belongs in a bounded box with a search over it.

## A cue with nothing to read is not a cue

`parseSrt` drops any block whose text carries no letter and no digit, and the
daemon's `parse_srt` does the same. It is one guard widened, not a new one: the
check there already dropped a block with empty content, and a block holding only
`_` is empty in every sense the reader cares about.

Reported as a subtitle that is "only - or _ ... blocking the view
unnecessarily", and the diagnosis in the report was right. These marks stand in
for dialogue the file is deliberately not writing down - usually because the
picture is already carrying it - so the overlay drew an empty box over the
words, at the one moment those words were burnt into the frame underneath it.

Measured over the 180 files in the download cache: **415 of 170,252 cues**,
across 16 files. 232 are a lone `_`, 88 a run of asterisks, 73 are music marks
with no lyrics under them, 8 a lone copyright sign, the rest stray dots and
dashes. The Americans is the worked example, and it is the same fact the
aligner section above already carries from the other side: the show burns
English subtitles into the picture for the Russian dialogue, and the English
`.srt` writes `_` through those scenes. One episode spends 67 of its 626 cues
that way.

Three things about it are load-bearing.

- **Letters and digits, not a list of the marks seen.** The next file uses a
  different one - the corpus already has four families - and an allowlist has to
  be extended for each. The test is `/[\p{L}\p{N}]/u` in JavaScript and
  `[^\W_]` in Python, which is `\w` without the underscore, which CPython
  defines as `str.isalnum()`. Checked over all 1,114,112 code points, the two
  disagree on **none** - so the two copies of this parser cannot drift here.
- **The markup comes off first.** The copyright cues are written
  `<font color=orange>(c)`, so a check reading the raw block finds the letters
  in the tag and keeps it. That costs a second markup parse per cue: measured
  over the corpus, `parseSrt` goes from 1.16ms to 2.03ms per file, paid once at
  attach. A cheap letter test on the raw block first is 40x faster and misses 9
  of the 415, which is the wrong trade for work nobody waits on.
- **A music mark is dropped alone and kept over lyrics.** `♪♪` is a box with
  nothing in it; `♪ Why don't you tell me` is a line, and `annotations.js` still
  colours it. Sound descriptions are words and are untouched - `[sighs]` stays,
  under `dimNonSpeech` as before.

**It is dropped at parse, so nothing downstream sees it**: not the overlay, not
the study strips, not next-line navigation, not the cue counts, and not the
aligner. That last one is why it was measured rather than argued - a placeholder
has a time and no counterpart, so it is a noise anchor. Over the 137 pairs
`bench/align` can settle with a text-derived truth, dropping them left the
shipped aligner's answer **unchanged on 132 and moved none**: no pair better, no
pair worse, no answer gained or lost.

**`bench/align/srt.mjs` reads subtitles itself** and did not get this guard, so
the bench still measures the unfiltered input. That is the measurement above,
not an oversight to fix blind - but a bench that stops matching what ships is
worth remembering before the next alignment change.

## Why the surfaces are built the way they are

Each of these was a reported bug. Undoing one brings the bug back.

- **Everything lives in a shadow root.** A host rule as ordinary as
  `span { font-style: normal }` cancels the markup italics; a player element
  appended later with an equal z-index paints over a CC button pinned at
  2147483647.
- **Hosts carry `all: initial` plus their geometry, inline and `!important`.**
  Inline `!important` outranks everything, including the adopted sheet's
  `:host` rules — so **never put anything load-bearing in a `:host` rule.**
- **Styles are adopted `CSSStyleSheet`s, not `<style>` elements.** Streaming
  sites ship a strict `style-src`; adopted sheets are not subject to the page's
  CSP. The CSS files are `web_accessible_resources` and fetched at runtime.
- **Visibility is `display` set inline, not the `hidden` attribute.** The
  host's inline `display` is `!important`, so the UA rule behind `hidden` could
  never win.
- **Fullscreen needs BOTH the top layer and the subtree. Painting and
  hit-testing are different questions.**
  Out of fullscreen, `toTopLayer()` promotes each host with `popover="manual"`
  + `showPopover()`; that is what keeps a surface above player chrome appended
  later at an equal z-index.
  In fullscreen the top layer is **not enough**: the browser delivers pointer
  events only inside the fullscreen element's subtree. Measured in a real
  fullscreen session — the panel is painted correctly over the film and
  `document.elementsFromPoint` at the centre of its own close button returns
  `VIDEO`, then `HTML`. Playwright refuses the click with "video intercepts
  pointer events". Out of fullscreen the same probe returns our host first.
  So while a session is open the hosts are appended **into** the fullscreen
  element (`fullscreenHolder()` in `content.js`), and because a `<video>`
  cannot hold children, the session is first moved onto the nearest ancestor
  that can — allowed without a fresh gesture while a session is already open.
  Do not "simplify" this back to top-layer-only: that is the
  "the fullscreen CC button does nothing" report, and the panel looks perfect
  while it happens.
- **Menus and popups get their own host** (`makeLayer()`), because anything
  drawn inside the panel is clipped by it.
- **`document` listeners are capture-phase.** Players routinely
  `stopPropagation()` on pointer events inside the player, which silences any
  bubble-phase listener exactly where it is needed.
- **Every host stops pointer events escaping in the bubble phase**
  (`keepPointersInside()` in `content.js`). The UI is built inside the frame
  that owns the `<video>`, so it sits inside the element the player binds
  play/pause to: a press on our close button worked *and then* paused the film.
  This is safe precisely because every one of our own document listeners is
  capture-phase. Apply it to any new host — including non-interactive ones; the
  toast is `interactive: false` and its Undo button is the thing people press.
- **Every placeable surface is held to the same lines, through one session.**
  Four boxes in the overlay (two subtitles, two word strips) plus two windows
  (the control panel, the study focus box), and a reader does not care which
  file built which. `openGuides(exclude)` / `guideNear(anchors, axis)` /
  `showGuides(atX, atY)` / `closeGuides()` in `content.js` are the whole of it:
  opened once when a gesture starts because every line costs a forced layout,
  and closed when it ends. The boxes reach them through `beginDrag`, the windows
  through `makeMovable`, and each window's own corner grips through
  `api.guides` — `panel.js` builds its grips itself, so it has to ask.
  `guidesFor` offers the picture's edges and middle (both rectangles when the
  film is letterboxed), every other box, and every host `makeMovable` has ever
  been given. **Alt suspends it**, read on every move rather than once, because
  "no, exactly there" is decided halfway through a drag. A snap with no line
  drawn is forbidden: a box that moves five pixels for a hand that moved one,
  with nothing on screen saying why, is indistinguishable from a bug — so a
  frame with no overlay in it does not snap at all, and a snap the clamp undoes
  draws nothing.
- **The map's window is centred on the playhead and clamped only at the start.**
  Zero is a certainty - no film has anything before it - and thirty seconds at
  the very beginning is not a moment anyone is syncing. The END is a belief, and
  on a player that fetches a new stream for every seek it is routinely wrong:
  `filmSeconds` answers "where this stream starts, plus what has arrived", which
  sits a few seconds ahead of the playhead and climbs with it, so `grew` is back
  at zero after every `loadstart` and the number is trusted. A clamp against
  that pinned the window near its right edge and left the mark creeping across
  it. Reported as "when I rewind the timeline of the video, the subtitle overlay
  play markers couldn't stay in the center and in sync"; measured off the
  screenshot, the window was 21 seconds behind where centring would have put it.
  What the clamp was defending does not need it - `to` is `from + span`
  whatever happens, so nothing ever shrinks at the end and the last thirty
  seconds are still drawn at full scale. The window simply runs past the credits
  into empty axis, which is honest: there is no film there.
- **A subtitle card is two rows, and the map's width is the reason.** Head with
  the identity, the reading and the verbs; then the map with Line up at the
  card's right edge, under "Line up all". The ask was for the reading, its clear
  and Line up all to share the map's line, and all three do not fit: measured at
  the 340px the panel opens at they take 185px of a 316px row and leave the map
  82 pixels. The map is the instrument, so the reading went up a line instead
  and the map keeps 181px. Anything added to either row is measured against
  that. Below a 520px body the head is two lines of its own - the name, then the
  reading and the verbs - because sharing one left "Night...." of a release name
  at 340px; the learn chip becomes a dot below 300px. The name is `flex: 1 1 0`
  because a wrapping flex line breaks on items at their **unshrunk** size - with
  `auto` a 372px release name pushed everything else onto a second line at every
  width under 600.
- **Again and Next are on the quick row, once, not on each card.** They move the
  picture by a line boundary and there is one picture; drawn per card they were
  the same control twice and made the reader choose a card before pressing
  either. The keyed subtitle decides whose boundaries are counted.
- **The Find screen is a target and three cards, and the target never moves
  by itself.** The `Into` chips at the top are the two subtitles in miniature
  (number, then what each holds); every source on the screen - the page's own
  list, a result row, Try the best 3 - attaches to the lit one. The route in
  (which plus, which card's name) lights the first; the chips and the "Add
  another as subtitle 2" button on the line under the search box move it.
  Nothing flips it after a pick: that was tried, and a second pick meant to
  *replace* a wrong release went to the other subtitle instead, invisibly
  until two were on screen (`picking a result does not move the target`). The
  three cards are in cost order - the page's file is exact and free, a
  translation is seconds, a search is a download and a guess at timing - and
  the translation is not offered for a language the page carries as a whole
  subtitle. `makePlan` reads `status.own` for that, so a page list arriving
  later redraws the block through `renderMake`'s key.
- **A language is chosen by its flag, and the code stays beside it.**
  Reported as "using only language tags makes it extremely hard to find what
  I'm looking for" - Prime lists twenty-odd languages as two-letter codes.
  `flagOf` is a convention (EN under the Union Jack), region-blind except for
  the variants OpenSubtitles keeps apart (pt-BR, zh-TW), and a code it does
  not know shows no flag rather than a wrong one. On a result row the code is
  the language alone and the flag carries the variant, because the language
  column is one fixed track across rows that are each a grid of their own -
  an `auto` track went ragged by row. Not on the cards: two cards are not a
  list to find a language in, and the flag's 16px come off the name.
- **The panel's title bar carries two double-click gestures.** The bar folds and
  unfolds; the **name** parks the panel back under the CC button. Tests that
  park it must aim at `.sso-win__title`, or they fold it and everything after
  them measures 0×0.
- **Nothing may overlap a control in a `.sso-win__head`.** The corner resize
  grips sit above the head, so the head clears them with `--sso-grip`-derived
  padding. Measured before that: the NE grip covered 169 of the close button's
  576 square pixels including its centre, so the × could not be pressed at all,
  on every window at every size. A harness check hit-tests every head control
  on every window we draw.
- **Study is two surfaces, and which one carries what is the design.** A strip
  of words per subtitle - a placeable root of its own, with `stripX`, `stripY`,
  `stripWidth` and `stripPlaced` beside the subtitle's own four keys, dragged
  and resized by the same gesture through `surfaceOf()` in `content.js`, so the
  two cannot drift apart - and one focus box holding the whole entry for the
  word being read. `study.js` owns only what goes in the strip: `api.studyDock`
  is the way in, `api.showStrip` says whether a subtitle has one at all. Hanging
  the words under the cue was the first version, and it made them impossible to
  put anywhere: "they should have their own places on the screen and Place
  button (or drag&drop) should allow to relocate/resize them just like the
  subtitle areas". The single rail that did both was reported four ways at once:
  "closing one study panel closes all", "disabling learning on a subtitle while
  the other one is enabled puts back both study panels", words piling up so
  nothing was ever the thing being looked at, and an animation that "makes the
  rest of the rails drift". Per-language closing is now structural - a strip
  belongs to one subtitle, and `trailOff` names the ones put away - rather than
  a flag on a shared surface.
- **The strip is a fixed-width box, and that is what stops the drift.** It takes
  the whole allotment the cue is capped to and centres its words in it, pinning
  them to the right end only once there are more than fit. Shrink-to-fit, an
  arriving word grew the box while the track slid inside it: measured, one
  arrival moved the left edge 7px and the width 13px, instantly, while the words
  slid the other way over 380ms. Two motions in different directions at the same
  moment is what "not stable" meant. The mask at the left edge is on the same
  switch, because a fade that is always on does to the oldest word exactly what
  the age fade is forbidden to do - at 14% of a 578px strip it put 81px of
  gradient over the first word, which no opacity assertion could see.
- **The fit is measured against the box, and re-measured when the box moves.**
  The row inside the strip is `flex: 0 0 auto` and therefore always exactly as
  wide as its cards, so comparing it with itself says "nothing is leaving" while
  cards are being cut in half at the strip's edge - read back off a screenshot
  as "kcasi" for "acikcasi". A `ResizeObserver` on the box does the re-measure,
  because a strip dragged narrower and a window resized never go through a word
  arriving, which was the only thing that used to recompute it.
- **The box itself is quiet until it is pointed at.** The cards carry their own
  background and edge; a second surface behind them is two elevation systems
  stacked, and with one card in a 672px box that left 500px of empty dark bar
  over the film. Hover, drag, resize and Place bring the field back, which is
  every moment the box rather than its contents is the thing being used. The
  language tag stays visible throughout, because it is the answer to "I even
  didn't understand it is rails".
- **The note marks are punctuation and what they bracket is the song.** Reported
  as "we colorize the musical note symbols, but not format the text between
  them". `findLyrics` in `annotations.js` decides where the singing is and
  `markLyrics` in `markup.js` turns it into `kind: "lyric"` runs, which the
  overlay draws italic in the same violet the marks carry. 1302 runs and 5134
  sung words over the 34 files in the cache that contain a song. Four things
  about it are load-bearing:
  - **The bracketing is per PHYSICAL LINE, and nothing is carried across a line
    break.** Measured over the 1316 cues with a mark in the 277-file cache: 574
    lines open and close on their own, 291 open only, 251 close only, and in
    **none** of them does an unmarked line sit between two marked ones. Every
    line of a song carries its own mark. The 44 cues that mix marked and
    unmarked lines are all a song beside something that is not one -
    `- ♪ Who by high ordeal ♪` over `- Okay, Claire, meet Paige.` - so a rule
    that carried state into the next line would sing the dialogue.
  - **A line that ENDS with a mark and does not begin with one starts inside.**
    That is the 251 continuation lines (`of your town ♪`), and reading their
    mark as an opening one formats the empty string after it and leaves every
    sung word as dialogue. Both halves of the test are needed: `♪ I'm gonna
    swallow my tears♪♪` ends with a mark and is plainly not a continuation.
  - **It runs over the WHOLE cue, after `splitAnnotations`, not run by run.**
    The corpus writes `♪ <i>Happy birthday to you</i>`, where the mark is in one
    run and every sung word is in the next. A pass that asked each run what was
    in it would find a mark with nothing after it and a lyric with no mark, and
    format neither.
  - **A span with nothing in it is not a song.** `Subs @Ivandrofly corrected
    ♪♪by` is a translator's credit with two adjacent marks in the middle of it,
    and a rule that formatted whole marked lines would put a violet italic
    e-mail address over the film.

  Lyrics are **not** dimmed by `dimNonSpeech` and sound descriptions still are.
  Sung words are words to read - very often the only thing on screen, and very
  often a second voice over dialogue that is on screen with them, which is the
  case the colour is there to answer. Written twice, in `annotations.py` and
  `annotations.js`; `test_js_parity.py` carries the eight measured shapes and
  diffs the runs, so the two cannot drift.
- **A meaning is a (word, line) pair, and both halves have to match byte for
  byte on both sides.** A word out of its sentence is a different question: a
  context-free translator answers "spare" with "parça", from its memory of
  "spare part", to a reader who just heard "can you spare a minute". So the cue
  text travels with the word - into `lookUp`, into the daemon's `/lookup` and
  `/gloss`, and into the key the answer is filed under, on disk and in
  `chrome.storage`. **The line sent must be the cue's own `text`, brackets, line
  breaks and all** - the same string `addCard` puts in `card.sentence`.
  `glossAhead` finds its words in a bracket-stripped copy and still sends the
  raw one, because tidying it files every answer where nothing will look for it
  and the whole prefetch silently does nothing. Nothing fails if you get this
  wrong; it just stops working.

  **What travels with the question is not the question.** The film the page
  announced and the two subtitle lines either side of this one go into the
  request as well - a line of dialogue means different things in different
  programmes, and a subtitle line is four or five words with the rest of the
  exchange around it. None of the three is in the key, on disk or in
  `chrome.storage`: they help ANSWER the question rather than changing which
  question it is, and keying by them would split one answer across every
  position in the file the word turned up in. `describeFilm` in `content.js`
  says nothing at all on a page that only guessed - a model told the wrong
  programme does not hedge, it answers confidently in that film's vocabulary -
  so the announcement and schema.org are the only two sources, and the tab
  title is not one. `glossAhead` has the neighbours for nothing because it
  walks the file in order; `lookUp` asks `api.cueNeighbours` for exactly the
  same two, or a word clicked by hand would be a different question from the
  one the prefetch answered.
- **The film's words are answered before they are said, and that is the design,
  not an optimisation.** A lookup made as its line arrived took 634ms on average
  and up to 1.4s over 22 words, against a line on screen for about two seconds -
  so the meaning could land under the next line. `glossAhead` walks the whole
  file once at attach, works out which words each line would mark, and sends
  them to the daemon in film order a chunk at a time; by the time a line
  arrives, its words are a disk read. It is keyed on the cue array's identity
  and the two languages, deliberately not on the rarity settings, so moving the
  threshold slider does not send the script again.
- **A phrasal verb is a second marking rule, not a variant of the first.** The
  rarity table answers "is this word rare in film dialogue" and is structurally
  blind to what a learner actually gets stuck on: "put up with" is three of the
  hundred commonest words in English and means nothing any of them mean, so
  every part of it ranks far inside any threshold and nothing is ever marked.
  `study/phrases.js` holds the matcher and the table, in the worker, for the
  reason `rarity.js` gives. Five things about it are load-bearing:
  - **`to` is not a particle and `be`/`have`/`do`/`go`/`get`/`let` are not
    heads.** Wiktionary files "have to", "go to" and "get to" as phrasal verbs;
    measured over the 174 English files in the daemon's cache, five of the eight
    commonest matches in the whole corpus were `to`-forms at 1412, 1315, 881,
    704 and 539 occurrences, and not one is a thing a learner needs pointed out.
  - **The table holds only what the corpus attests.** The category is broad -
    "rust out", "deck up", "buck for", "kick over" - and a first version shipped
    the unattested tail on the theory that never-said means rare. Measured
    against one episode: every phrase that read as noise came from that tail and
    every one from the counted part was worth knowing. 1274 phrases ship; 3293
    were dropped.
  - **Once per film for the CARD, every time for the UNDERLINE.** They are two
    promises. "These words are one thing" is true every time it is said; "here
    is what it means" is worth saying once, and "come on" is said 1305 times in
    the corpus.
  - **Only the phrase's own words are marked.** "Pick it up" underlines `pick`
    and `up` and leaves the pronoun alone, or a reader learns the pronoun
    belongs to it. A single particle may sit up to three words from its verb; a
    fixed three-word phrase takes no gap at all.
  - **A phrase takes a place before a word does.** A rare noun can be got from
    the picture and the rest of the sentence; a phrasal verb cannot be got from
    anything. Measured on the Battlestar miniseries: 69 phrases and 636 word
    marks in part one, 63 and 499 in part two.

  `tools/build-phrases.mjs` builds the table and `tools/measure-script.mjs`
  applies the same rule with the same matcher, so the report keeps describing
  what the overlay does. **If you change one, change both** - the same standing
  requirement the name rule carries.
- **A name is a kind, not a filter, and there are two sources of evidence.**
  239 of the 860 words the overlay marked in the Battlestar Galactica miniseries
  were proper nouns (27.8%; 193 of 682 in part two), because a name is not in
  the frequency table and "not in the table" ranks rarer than everything that
  is. They also cannot be translated: MyMemory answered "viper" with "Engerek!",
  the snake, and "adama" with a street in Warsaw. `namesIn` decides from the
  WHOLE file - capitalised where a sentence did not just start, in at least half
  of its occurrences - because every name opens a line sooner or later and one
  line cannot tell. The second source is brackets: the capitalisation test never
  sees a speaker label, since brackets are cut from the evidence, but the overlay
  still renders and marks the words inside them, so a capital inside a bracket is
  a name too. The rule is character for character the one in
  `tools/measure-script.mjs`, so `docs/reports/what-the-script-is-worth.md`
  keeps describing what the overlay does. **If you change one, change both.**
- **Meaning has three tiers and the bottom one needs nothing.** A model that
  sees the line (`gloss_model`, an OpenAI-compatible endpoint, by default one
  running on this machine); Google for a bare word (`google_api_key`); then a
  free archive that needs no key at all. The extension's own copy in
  `study/lookup.js` has only the bottom tier - a model needs a key or a local
  server and neither belongs in a content script - so with the daemon down it
  keys answers by word alone, because the archive allows about 600 words a day
  and keying by line would spend that on one film.

  **The top tier was unreachable from the by-hand path for months, and a name
  is the whole of it.** `study/lookup.js` imports the daemon's client as
  `daemon`; `resolve`'s fifth parameter was called `daemon` too and held the
  BOOLEAN `daemonUp()` returns, so `daemon.lookup(...)` threw "up.lookup is not
  a function" inside a try whose catch reads "went down between the probe and
  the call". Every word a reader clicked went to the free archive while the
  daemon and its model answered nothing, and it was invisible because the
  archive answers. `Serme<x id="1"/>` under a word is what it looked like from
  the reader's side. The prefetch was never affected - `background.js` sends
  `gloss` straight to the daemon - which is why a film's marked words were
  glossed well and the ones clicked by hand were not. The parameter is `up`
  now. Do not rename it back.
- **Lowercasing a word is a property of its language, so it takes the
  subtitle's language.** `study.js` folds every word through `fold(word,
  language)` rather than `toLowerCase()`, because Turkish disagrees with the
  default twice: `"İyi".toLowerCase()` is `i` plus a combining dot, and
  `"Işık".toLowerCase()` has a dotted i where Turkish wants the dotless one.
  Neither form is in any frequency table, and a word the table does not hold
  counts as rarer than the 30,000th word in it - so `iyi`, the 26th commonest
  word in Turkish film dialogue, was marked as very rare and took one of the
  line's two places every time it was said. Measured over the Turkish subtitle
  in `srt-viewer/subtitles`: 78 of 5,122 tokens fold differently under Turkish
  rules, 61 of them into words the table knows. Anything comparing a term
  against text has to fold BOTH sides the same way - the card's own quotation
  of the line was the second bug, where the fixed term could no longer be found
  inside a sentence folded the old way.
- **Study gets first refusal on the press AND on the release.**
  `claimPointerDown` deliberately declines a plain tap on a word, because the
  box has to stay draggable by its words and a tap is only a tap once it has
  failed to move. `onCuePointerUp` therefore asks `claimPointerUp` before
  forwarding the click to the player. Without that, tapping a word pinned it
  *and* played or paused the film - measured - and made the "pause when a word
  is clicked" setting impossible to switch off.
- **A carried release timing claims that one number described the film, and the
  film has to support that.** The memory hangs on the release rather than on the
  file, which is right, but it stored the correction as it stood when the reader
  stopped watching - and on a film they had been re-correcting all evening that
  is the release's gap plus a film's worth of drift. Measured over 61 handovers
  between episodes of one release family: overall the memory is a coin flip,
  beating "carry nothing" in 28 of 61 with a median error of 5.4s against 5.8s.
  Split by whether the film held still it is two different features. Where the
  corrections drifted by two seconds or more across twenty minutes of film,
  carrying the last one missed by a median of **10.2 seconds against 2.6 for
  carrying nothing**. So `correctionsDrifted` refuses, and deletes the entry
  rather than leaving a stale one for the next episode. Reported as "after
  starting a new episode, previous one's sync shift preserved wrongly": six of
  the last six carried timings in the log were undone by hand within seconds.
- **The drift is a measurement, not a message, and it does not outlive its
  file.** `driftEstimate` is read by the toast that announces it once and by the
  card's third row, which stands for as long as it holds - because a toast
  offered once, half an hour into the film, was the only route to a speed
  anywhere in the interface. Read out of the log: 33 offers, 6 speeds ever
  applied, none of them to the leading subtitle, while films drifting 0.8% to
  1.4% were corrected by hand ten to twenty-five times each. `attach` clears
  `corrections` and `driftOffered` now; it did not, so a slope could be fitted
  across two subtitles that never shared a timeline and the second film of an
  evening could never be told it drifted at all. **`noteCorrection` notifies**,
  because `setOffset` notifies before it records the correction and a paused
  film - which is when a reader is fixing the sync - has no later round to carry
  it.
- **Ad time belongs to the playback, not to a subtitle and not to the tab.**
  `state.adDriftMs` is cleared by a new programme (`noticeProgrammeChange`) and
  by nothing else. `attach()` used to clear it, which destroyed the correction
  belonging to the track already on screen. Use `forgetAdDrift()`; there are
  three callers and they all have to forget the stamp as well as the number.
- **What a page may tell the extension is a STANDARD, with exactly one
  exception.** This is meant to be published, so a contract only one site
  implements is worth nothing. Three sources, and the order matters:
  - **schema.org (JSON-LD)** for identity. `pageInfo()` reads `name`,
    `partOfSeries.name`, `episodeNumber`, `partOfSeason.seasonNumber`,
    `datePublished` and `duration`, through `@graph` and array `@type`, because
    that is how site generators emit it. The series outranks the episode's own
    name in `SOURCE_RANK`, and that is load-bearing: an episode page names
    "Baggage" and "The Americans", and only the second can be looked up
    anywhere. `episodeNumber` is read as a NUMBER, so it never competes with
    `matchEpisode` scraping a digit out of a title.

    **It is also what says the programme CHANGED**, and the two readings have to
    stay the same reading. `statedProgramme()` builds the mark out of the series
    name and the stated season and episode - the search's own input - so the
    mark moves exactly when the query would move. They used to disagree: the
    detector keyed on the element's duration and the search on the page's
    metadata, and the window where the two disagreed was the window right after
    an episode changed. A stream produced as it is sent has no length for the
    first seconds of every episode, `noticeProgrammeChange` reads a lengthless
    mark as "ask again later", and so the last episode's identity was held over
    the new picture. Measured on the catalogue app 2026-08-25, one transition:
    the tab title moved between 09:30:32 and 09:30:42, the new subtitles went up
    at 09:30:47. Over 37 transitions in that log 31 were noticed unprompted and
    6 followed the reader touching something.

    **`statedSeconds` prefers a `VideoObject` and `statedProgramme` refuses
    one**, and that asymmetry is deliberate. A VideoObject describes the encode,
    so it knows the length to the millisecond - and its `name` is the media
    file's own name, written only once playback starts, so an identity built
    from it changes in the middle of an episode. The work (`Movie`, `TVEpisode`,
    `TVSeries`) is in `<head>` before a frame is decoded. Do not "simplify" the
    two into one reader.

    **The stated mark carries no duration on purpose.** A length that grows as
    the stream arrives is what used to churn it - 2701, 146, 2701, 530 over one
    evening, each flip taking both subtitles off. The length-and-title mark
    stays as the fallback for the sites that state nothing, which is most of
    them, and a harness check pins that shape so it cannot be quietly dropped.
  - **`data-sso-now-playing` on the video**, the announcement, and the one
    source that is a promise rather than a guess. `docs/reports/now-playing-contract-2026-08-30.md`
    is the whole of it. Two things about it are easy to undo by accident:
    **`upNext` is not part of the identity** (a page that changes only what is
    next has not changed what is playing, and reading it as a change takes the
    subtitles off mid-episode), and **`readIdentity` is one function** used for
    the announcement and for the `upNext` inside it, because a prefetch that
    validated more loosely than the attach would search for something the
    attach then refuses.

    **What the prefetch may spend is two gates, held in two places.** The search
    goes out on the announcement - free, unmetered, cached six hours by the
    daemon. The downloads wait for `noticeUpNext`'s halfway mark in
    `content.js`, which is where the next episode stops being a guess, AND for
    `warmNext`'s allowance check in `background.js`: the day is five downloads
    anonymously and ten with an account, a pair costs two, and a reader who
    watches five episodes must not find the fifth refused because two were spent
    on one they did not. `allowanceLeft` is whatever the last real download
    reported and is unknown until something has been downloaded at all, which
    means no prefetching on a first run. **`planFor` is called by both the
    attach and the prefetch on purpose** - a prefetch ranking by its own rules
    would download one file and the attach another.
  - **Media Session** for identity on sites with no structured data. Measured:
    an isolated world CAN read `navigator.mediaSession.metadata` that the page
    set. All three of `title`, `artist` and `album` are offered as candidates,
    because no standard says which carries the programme - one site puts the
    channel in `artist`, another puts the series there.
  - **`data-sso-time-offset` on the video**, in seconds, the only invented
    thing here. A stream that cannot be seeked is seeked by fetching a new one
    starting at the moment asked for, so the element's zero can be twenty
    minutes into the film. Both standards were tried and neither carries it:
    ffmpeg `-copyts` does not survive the MP4 muxer (Chrome reports
    currentTime 0 and buffered.start(0) 0 either way, measured side by side),
    and `MediaSession.setPositionState` has no getter.
  - **`data-sso-seek="film"` on the video**, the other half of that, and the
    second invented thing. Such a stream cannot be seeked by writing the
    element either: measured 2026-08-23 against the local player, `seekable`
    was the empty range [0, 0] while `buffered` held [0.08, 8.02], and every
    write came back 0 on the next read - backwards inside the buffer, forwards
    past it, past zero - each firing `seeking` and `seeked`. T and Y therefore
    threw the picture to the start of the stream, further back the longer it
    had played. A page carrying this attribute is ASKED: the moment goes on
    `data-sso-seek-to` in film seconds and a bubbling `sso:seek` event is
    dispatched on the video. Always at or before the moment given. `seekFilm`
    in `content.js` is the only place that writes or asks, and it reads the
    clock straight back to tell a player that moved from one that did not.
- **Nothing may assume the element's clock is the film's clock, or that its
  duration is the film's length.** `streamNowMs()` and `elementSeconds()` in
  `content.js` are the two directions and the only places that know; use them
  rather than `video.currentTime`. `filmSeconds()` is the length: the element's
  own duration is only what has ARRIVED on a stream produced as it is sent -
  3.878, 9.675, 18.476, 33.408 over the first fifteen seconds, measured in
  Chrome against a real 46:13 - and `seekable` cannot tell that apart from a
  short file, because Chrome reports one range over what has arrived. So a
  length seen to GROW ONCE is distrusted for the rest of that resource, and
  what the page states in schema.org is used instead. Two things about that
  counter are load-bearing and were each got wrong once. It is a count and not
  a time window: a stream is written in bursts and the gaps are seconds long,
  so a window said "still growing" then "settled" ten times in twenty-four
  seconds, and every flip took both subtitles off and put them back. And the
  threshold is one growth, not two: a duration arriving from NaN is not a
  growth, it is the first reading, so a player that states its length once and
  late still keeps its map at one. Raising it to two was measured costing ten
  seconds of "there is no video playing" at the start of every remuxed
  playback - twenty consecutive samples at 500ms with no video reported.
- **Nothing may assume the tick is 50ms of FILM.** It is 50ms of wall time, so
  at 2x playback it is 100ms of film and at 4x 200ms. Anything testing "are we
  near the end of this cue" has to work from the step the playhead actually
  took (`now - was`), not from `TICK_MS`. `pauseAtLineEnd` is the worked
  example, and the reason the harness's `currentTime` is configurable: a static
  playhead cannot show any of this, and the case that teleports it to 2.98s
  passed against a feature that was broken at every speed but one.
- **`api.daemon` never rejects, and callers rely on it.** A channel failure -
  the extension reloaded under an open tab - comes back as `{ transportError }`
  in the same shape the worker uses for its own errors. Every call site is an
  `await` inside something started from a click, which cannot catch. Anything
  new that starts async work from a handler goes through `api.detached(promise,
  "What it was")` so the failure is said rather than dropped.
- **`saveOffset` is throttled, and `loadOffset` reads the queue first.** The
  offset is written on every pointermove of a map drag and every 80ms of a held
  nudge. The pending value is newer than the stored one, so re-attaching the
  same file inside the window must not read back the older number.
- **A drag ends on `pointerup` AND on a move with no button held.**
  `event.buttons === 0` means the press ended somewhere we never heard about;
  without that branch the gesture outlives it and the next move — or the next
  click anywhere — re-times a subtitle or saves a word. It is in `makeMovable`,
  every resize grip, the timeline strip and both study sweeps. Copy it.

## Cost to keep in mind

**A freeze here is forced layout, not CPU.** Script time on the nested-player
vehicle is single-digit milliseconds a second; what stalls a frame is the
browser being asked to lay the page out again, and a CPU profile cannot see
that work at all. `Performance.getMetrics` over a fixed window is the
measurement — `LayoutCount`, `RecalcStyleCount`, `LayoutDuration` — never a
sample profile.

Two paths run hot and both are now guarded. Keep them that way.

- **`attachToCorrectParent` runs on every tick — twenty times a second — and on
  every pointer event.** `onPointerMove` fires for `pointermove` **and**
  `mousemove`, so a moving hand raises it about 240 times a second. Placement is
  still checked on every one of those (a site that removes our host has to be
  answered on the next tick), but the *re-raise* — `hidePopover()` +
  `showPopover()` on every host and every floating layer — is throttled to
  `RAISE_MS`. Fullscreen changes pass `force: true` and are never held back,
  which matters because that is the one moment the re-raise is not optional: the
  fullscreen element joins the top layer after us.
- **`rescale()` is a forced layout every time it runs** — it removes a transform
  and then reads `getBoundingClientRect`, a write followed by a read. Both
  `panel.js` and `study.js` gate it behind a `settle()` memo keyed on the
  destination *and the host*, so it runs when a surface actually moves and not
  otherwise. The host is part of the key because `turnOff` drops the focus box
  and `turnOn` builds a fresh one. A viewport resize is the other way the scale can
  change without a move, so `panel.js` answers that where `clampIntoView` is.

Measured with two subtitles attached, on `tests/frames`: panel open and mouse
still, 11.4 layouts/s against 0.8 with the panel shut. Mouse moving, 19.9
layouts/s and 49.6ms/s of task time before the two guards, 13.3 and 40.2ms/s
after. Two harness checks pin it — "a surface that has not moved is not measured
again" fails at 240 measurements for 60 pointer events without the memo, and its
companion asserts the other direction so the memo cannot be "fixed" by deleting
the measurement.

Adding work to either path is how this comes back.

**The aligner runs in the worker, not on the page.** Attaching a second
subtitle ran `align.js` on the page's thread - 86 to 96ms of one task on a
film-length pair, all but a few milliseconds of the attach - and the
evening's perf lines put every long task at an attach. `autoAlign` and the
panel's candidate comparisons now ask the worker (`sso:align`, which loads the
same `align.js`); the page's timer waits 1 to 14ms instead. The page aligns
locally only when the worker cannot answer. `tools/measure-attach.mjs` is the
measurement: it replays a real pair and profiles the page, and its caller
chains are how a regression here gets found. `snapNear` and `proposeAnchors`
still run on the page, and may: on the same pair in V8 they take 0.03 and
0.04ms at the median (0.17 and 0.38 at most) against 105ms for `alignSteps`.

**The map drag is not one of them, and that was checked rather than assumed.**
Reported alongside the drag "fighting back" as "performance problems". Over the
46 logged ten-second windows that contain a map drag: 0.2 to 0.4ms of script per
pointer sample, 23.5ms of handler time in the window at the median, and the same
three long tasks a second a window with no drag in it has. What reads as the
interface resisting is the springback above, plus a hunt of five or six gestures
where one should do - 60 seconds of film across a 181px strip is 331ms per
pixel, and the 15s scale that fixes it is one click away that nothing tells the
reader to make.

**`samplePerf` in `content.js` is how to measure the real thing.** The vehicle
is one video and three short documents; the reports are about streaming sites
carrying five frames of player and adverts. It counts long tasks — one turn of
the event loop past 50ms, which *is* the freeze — with the tick and the pointer
handler timed beside them, and traces a `perf` line only for a window that
actually had one. A quiet ten seconds sends nothing, and neither does a hidden
tab: background timers are clamped to about one a minute, so the "long task"
there is the tab waking up. Read it out of `subtitle-daemon/logs/<date>.jsonl`
rather than asking anyone to reproduce.

What the first day of it said, over 505 windows: **our share of long-task time
was 0.0% to 0.3% on every host**, including the two the freezes were reported
on. The worst tasks, around 3.4s, arrived at the same instant across unrelated
tabs — machine-wide, not per-page and not ours. Read that as the extension
being ruled out, not as the sites being fine.

## Tests

Four checks. The first three need no dependencies and print PASS/FAIL
themselves; the fourth needs a real browser, and says so if it cannot find one.

```bash
node tests/worker.mjs          # the service worker, with Chrome stubbed
node tests/stalled-sync.mjs    # a search in front of a convergence that never ends
python3 tests/serve.py         # then open, in a browser:
#   http://127.0.0.1:8997/tests/harness.html    the overlay in a deliberately hostile page
#   http://127.0.0.1:8997/tests/fallback.html   the fetch path without the daemon
#   http://127.0.0.1:8997/tests/options.html    the settings page as its lists grow

# and the one the other three cannot ask - the unpacked extension in Chrome,
# with the video in a cross-origin frame under a full-viewport interceptor:
npm i playwright-core          # anywhere; this repo does not depend on it
PLAYWRIGHT_PATH=<that>/node_modules node tests/frames/run.mjs
```

Use `tests/serve.py`, not `python3 -m http.server` — see `tests/README.md`.

`harness.html` loads the real `src/` files from disk, so it tests shipped code.
Counts go in the commit message (the convention is a trailing line like
`173 overlay, 25 fallback, 19 worker, 320 daemon`).

**A stub that is more forgiving than the API it stands for is not a test.**
Two of these have already hidden a whole feature that never ran:
`getManifest` returned a `css` key the real manifest does not have, so an
`insertCSS` that throws in Chrome looked fine and took the `executeScript`
after it down with it; and the storage stub handed every reader the same array
object, so three concurrent deck saves pushed into one array and all survived
by accident. Both now reject and copy the way the real thing does. When you add
to a stub, make it refuse what Chrome refuses.

**The daemon suite is part of this extension's net**, not a separate project:
`subtitle-daemon/tests/test_js_parity.py` runs `src/subtitles/*.js` under node
and diffs it against the Python, and `test_align.py` drives `src/align.js` over
the real subtitle corpus. A change to either side needs `uv run pytest` in
`subtitle-daemon/` as well.

**A new check has to fail against the old code before you trust it.** Revert the
fix, run it, see the reported symptom in the failure message, put the fix back.
Three checks written this way caught real holes their authors had not thought
of — the toast host missing a guard, the settings window being a separate
surface, and a search fix that four green suites said was complete.

**The harness cannot see the frame problem above.** It is a single document, so
`tests/frames/` exists for that: two `serve.py` instances on two ports, which
are two origins, a player page in a nested iframe and a fixed full-viewport
interceptor the top page can switch on. Twelve assertions, and the two that
matter most are the reverse ones - a video in the top frame must still draw
everything in that one frame, and no second frame may do anything.

Two things about it that cost time to learn:

- **The player page needs a real video file**, not a `defineProperty` on
  `duration`. The single-document harness gets away with that because it loads
  `src/` as page scripts; here the content script is in the isolated world,
  where a page-world redefinition is invisible, `duration` reads NaN and
  `pickVideo` correctly rejects the page. `clip.mp4` is 95s of flat colour at
  6KB, and the ffmpeg line that made it is in `player.html`.
- **Wait for the thing, do not sleep.** Everything here is settled by a tick
  that is 500ms when nothing is attached, behind a video loading over a socket,
  behind an extension installing. And the CC button fades after 2.6s of
  stillness by design, so a poll that only looks is racing that timer - it has
  to keep the pointer moving. Both of those produced a check that passed twice
  and failed on a cold profile.

## The manifest, and two things that are load-bearing in it

- **`content_scripts[0]` has `js` and deliberately no `css`.** Every stylesheet
  is fetched at runtime and adopted into a shadow root, because streaming sites
  ship a strict `style-src`. Anything passing `scripts.css` to
  `chrome.scripting.insertCSS` therefore passes `undefined`, and Chrome answers
  that with *"Exactly one of 'css' and 'files' must be specified"* - which is
  how both re-injection paths spent their whole life throwing on their first
  line. `inject()` in `background.js` is the only caller; keep it the only one.
- **`host_permissions` includes `<all_urls>` and needs to.**
  `chrome.scripting.executeScript` requires a host permission for the target,
  and the sweep over already-open tabs on install has no `activeTab` grant to
  borrow. It is not extra access: `content_scripts` already matches
  `<all_urls>`, so this only lets the programmatic API reach what the
  declarative one already does.

## Reloading during development

`chrome://extensions` → reload. The content scripts tear down and re-inject
themselves, and the service worker re-injects into every open tab on update -
which now actually happens, so a page reload should not be needed. Reload the
tab anyway when touching `background.js`, since the worker does not re-run for
tabs that already have a current content script.
