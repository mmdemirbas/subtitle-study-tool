"""The aligner has to say yes to the same film and no to a different one.

The extension can work out how far apart two subtitles are and shift one to
match the other. The arithmetic is in `browser-extension/src/align.js` and its
own harness covers the shapes: exact offsets, the framerate ratios, partial
tracks, bad input. What that harness cannot cover is the only question that
actually matters, which is where the line goes between "these are the same
film" and "these are not".

Synthetic cue lists are too easy. Two invented films score around zero, so any
threshold at all separates them and the test passes whatever the constant is.
Real subtitle files do not. On the seventeen files this was first written
against (2026-08-05), the lowest-scoring genuine pair scored 3.55 and the
highest-scoring *wrong* pair 3.11, four hundredths of a decade of margin.
Measured on 2026-10-13 over 367 files, the two halves overlap outright: the
lowest-scoring genuine pair, two files of The Americans S01E01
(3635798|8036186), scores -2.03, and the highest-scoring wrong pair, Overboard
against Legally Blonde 2 (1235801|414314), scores 12.13. No single threshold
separates them, which is why the gate that matters is the one where a shift
is applied without asking - see test_the_gap_is_still_a_gap. A gate tested
only against invented data would sail past all of that and start silently
shifting subtitles by twenty seconds.

So this runs the real thing over the real corpus - every subtitle file in the
repository, every pair - and asserts the gap is still a gap.

Which files are the same film is DERIVED from what each file says about
itself - the `movie_name` its sidecar was downloaded with - rather than named
by hand. An earlier version named them, and the naming rotted: this corpus is
the live download cache, so every subtitle downloaded since added pairs nobody
had labelled, and the rule "anything not named together is a different film"
turned every correct answer about those pairs into a failure. It reported
`3632113|3632269` as a wrong pair accepted at confidence 390.89 - two files
whose sidecars both say "The Americans - S01E06 Trust Me", lined up at an
offset of zero.

Two of the fifty carry no metadata at all. Those are declared below, and a
guard fails on any further one rather than letting it quietly default to
"a different film from everything".
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import statistics
import subprocess
from collections import Counter
from itertools import combinations
from pathlib import Path

import pytest

from subtitle_daemon import titles

REPO = Path(__file__).resolve().parents[2]
ALIGN_JS = REPO / "browser-extension" / "src" / "align.js"
CACHE = REPO / "subtitle-daemon" / "cache" / "subtitles"
VIEWER = REPO / "srt-viewer" / "subtitles"

TIME = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)")

# The files whose sidecar carries no identity at all, named by hand because
# there is nothing in them to derive one from. `test_every_file_says_what_it_is`
# fails on any file that is neither derivable nor listed here - which is the
# guard the previous version lacked, and the reason an unlabelled download used
# to become "a different film from everything" in silence.
NO_METADATA = {
    "11911329": "mercy 2026",  # Mercy.2026.1080P.WEB.H264-POKE.srt
    "12466148": "crime 101 2026",  # Crime.101.2026.1080p.WEB.H264-ETHEL-HI.srt
}

# What a download was SEARCHED for, which the download itself does not record.
#
# `/fetch` stores what OpenSubtitles returned for one file id, and for a large
# part of the catalogue that response carries `movie_name: null` - so a file can
# be perfectly good and still say nothing about which film it is of. Every
# download made deliberately, by `bench/align/expand.mjs` or by hand, is
# recorded here with the title it was asked for.
#
# One file, read by both sides. When the bench corpus was doubled, the fix for
# this went into the JavaScript reader and not into this one, and 36 unlabelled
# downloads turned three assertions here red while every JS check stayed green.
# A second copy of the answer is how that happens.
LABELS = REPO / "bench" / "align" / "labels.json"

# Same episode, but a cut that no single offset can fix.
#
# 3637194 is a differently-cut release: against 12574865 the divergence runs
# from about +1.3s at the start to +21s at the end, so no offset and no rate
# lines them up. Which files it does and does not align with is the evidence -
# it matches the two Turkish files (confidence 36 and 33), which were timed
# from the same cut, and refuses both English ones. Refusing is correct, so
# these are excluded from both halves rather than asserted on.
DIFFERENT_CUT = [{"3637194", "12574865"}, {"3637194", "8036186"}]


def _starts(path: Path) -> list[int]:
    out: list[int] = []
    for line in path.read_text("latin-1").splitlines():
        if "-->" not in line:
            continue
        found = TIME.search(line.split("-->")[0])
        if found:
            h, m, s, ms = (int(x) for x in found.groups())
            out.append(((h * 60 + m) * 60 + s) * 1000 + ms)
    return out


def _same(name: str | None) -> str | None:
    """One spelling for one film, so two sidecars can be compared.

    Whitespace because the names arrive with double spaces in them - "The
    Americans - S01E06  Trust Me" - and case because nothing guarantees it.
    """
    if not name:
        return None
    return re.sub(r"\s+", " ", name.strip().lower())


def _noted() -> dict[str, str]:
    """What each deliberate download was asked for, if the file is there."""
    try:
        rows = json.loads(LABELS.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return {
        stem: film
        for stem, row in rows.items()
        if isinstance(row, dict) and (film := _same(row.get("film")))
    }


# "Series - SxxEyy  Title", which is how OpenSubtitles writes an episode's
# movie_name. The parts are taken apart because the whole string is not one
# spelling of one film: the same episode of The Americans arrived as "The
# Americans - S01E04  In Control" and "ジ・アメリカンズ - S01E04  In Control",
# and the aligner put them together at confidence 79 while the names said
# they were different films.
EPISODE = re.compile(r"^(?P<series>.+?)\s+-\s+S(?P<season>\d+)E(?P<episode>\d+)\s+(?P<title>.*)$")

# Files whose metadata contradicts itself, excluded from both halves.
#
# Monk's first three episodes are numbered two ways: the two-part pilot is
# S01E01 and S01E02 in one scheme and one episode in the other, so "S01E02"
# is "Mr. Monk and the Candidate II" on one upload and "Mr. Monk and the
# Psychic" on the next, and a release named Monk.S01E02 sits under a
# movie_name that says Psychic and aligns with the pilot at confidence 940
# and a shift of zero. Thirteen applied pairs across those files, every one
# with two names that disagree. No rule over the names can settle which
# episode a file is, so the aligner's answer about them is not judged either
# way - the same treatment DIFFERENT_CUT gets, for the same reason.
AMBIGUOUS_EPISODES = {("312172", 1, 1), ("312172", 1, 2), ("312172", 1, 3)}
# The identity such a file gets: not None, which is "nothing said" and what
# test_every_file_says_what_it_is guards against, but "no opinion".
NO_OPINION = "?"


# A download whose release names another film than the one it is filed under.
#
# OpenSubtitles files a subtitle under the title its uploader chose, so a
# sidecar's movie_name and imdb_id can be wrong while the release name is
# right. 5037419 is filed under The Matrix (tt0133093) and named
# "The.Matrix.Revolutions.2003.REMASTERED...": it lined up with all seven
# Revolutions files in the cache, at confidence 32.5 to 1080.7, and the test
# below called that "a different film was shifted without asking" - the
# aligner was right and the label was wrong. The extension refuses the same
# file by its name (namesAnotherFilm in daemon.js, 2026-10-24). A sidecar
# carries no year of its own, so the film's year is the one most releases
# filed under the same id name, when it is a majority; a release naming a year
# more than one off it is another film. Over the 157 film downloads with an id
# and a release on 2026-11-10 that finds two: this one, and 123399, filed
# under Salt (2010) and named "Hail Ceaser 2016". Neither half can judge such
# a file, so it gets NO_OPINION.
def _misfiled(sidecars: dict[str, dict | None]) -> set[str]:
    years: dict[str, list[int]] = {}
    said: dict[str, tuple[str, int]] = {}
    for stem, sidecar in sidecars.items():
        imdb = str((sidecar or {}).get("imdb_id") or "")
        release = (sidecar or {}).get("release") or ""
        if not imdb or not release or EPISODE.match((sidecar or {}).get("movie_name") or ""):
            continue
        guessed = titles.guess(release)
        if guessed.year is None or guessed.season is not None or guessed.episode is not None:
            continue
        years.setdefault(imdb, []).append(guessed.year)
        said[stem] = (imdb, guessed.year)
    misfiled: set[str] = set()
    for stem, (imdb, year) in said.items():
        common, votes = Counter(years[imdb]).most_common(1)[0]
        if votes * 2 > len(years[imdb]) and abs(year - common) > 1:
            misfiled.add(stem)
    return misfiled


# A file holding a small part of what its film's other files hold.
#
# Two kinds are in the cache. Forced narratives: 122240 and 5086676, Salt, 21
# and 42 lines where the film's other files hold a median of 996 - only the
# lines spoken in Russian. And one CD of a multi-CD release: 12534919, the
# third of three of The Matrix Revolutions, 184 lines against 1069, timed
# from its own zero. Each is the film in name and not in what the aligner is
# asked, because a dozen lines against a whole film is scored on a dozen
# lines: the four weakest pairs the aligner applied by itself on 2026-11-10,
# at confidence 9.12 to 13.55, all had a Salt forced file in them, under the
# best different-film pair at 13.91. A quarter of the film's median, among
# three files or more, sits in a wide gap: those three hold 2.1%, 4.2% and
# 17.2% of it, and the next file up 40.0%. Neither half can judge such a
# file, so it gets NO_OPINION.
PART_OF_FILM = 0.25


def _partial(starts: dict[str, list[int]], films: dict[str, str | None]) -> set[str]:
    members: dict[str, list[str]] = {}
    for stem, film in films.items():
        if film and film != NO_OPINION and stem in starts:
            members.setdefault(film, []).append(stem)
    partial: set[str] = set()
    for stems in members.values():
        if len(stems) < 3:
            continue
        median = statistics.median(len(starts[stem]) for stem in stems)
        partial |= {stem for stem in stems if len(starts[stem]) < PART_OF_FILM * median}
    return partial


def _identity(stem: str, sidecar: dict | None, noted: dict[str, str], series_imdb: dict[str, str]) -> str | None:
    """What film a cached download is of.

    Its own sidecar first, because that is the download speaking about itself.
    An episode is keyed by the series' imdb id where the sidecar or a sibling
    knows it, else its name, with the episode's own title - the number is the
    uploader's and the title is the programme's. Then what it was searched
    for, for the large part of the catalogue whose `movie_name` comes back
    null. Hand-written names last and only for the two files that have
    neither. NO_OPINION for the files whose names cannot be trusted, which
    `_relation` keeps out of both halves.
    """
    if stem in NO_METADATA:
        return NO_METADATA[stem]
    name = (sidecar or {}).get("movie_name")
    parsed = EPISODE.match(name or "")
    if parsed:
        series = _same(parsed["series"]) or ""
        imdb = str((sidecar or {}).get("imdb_id") or series_imdb.get(series) or series)
        season, episode = int(parsed["season"]), int(parsed["episode"])
        if (imdb, season, episode) in AMBIGUOUS_EPISODES:
            return NO_OPINION
        # "(1)" and "(2)" on a two-part title are the uploader's again.
        title = _same(re.sub(r"\s*\(.*$", "", parsed["title"])) or ""
        return f"{imdb}:s{season:02d}e{episode:02d}:{title}"
    return _same(name) or noted.get(stem)


def _episode_key(sidecar: dict) -> tuple[str | None, int | None, int | None]:
    """The imdb id, season and episode a sidecar names, fields first, then its name.

    The id is digits only: the cache holds it as "470752", "tt6268280" and
    "tt0420223", and those spellings must not make one film two.
    """
    imdb = re.sub(r"\D", "", str(sidecar.get("imdb_id") or "")).lstrip("0") or None
    season, episode = sidecar.get("season"), sidecar.get("episode")
    parsed = EPISODE.match(sidecar.get("movie_name") or "")
    if season is None and parsed:
        season, episode = int(parsed["season"]), int(parsed["episode"])
    return imdb, season, episode


def _translated_from(
    sidecar: dict, sidecars: dict[str, dict | None], films: dict[str, str | None]
) -> str | None:
    """What film a subtitle the daemon translated is of: its source's.

    A translation keeps its source's cue times, so the aligner lines the two up
    at a shift of zero and a confidence above 600, which is the right answer.
    But its `movie_name` is the title the translation request carried, not the
    name a download arrived with: "Not Suitable for Work" beside "Not Suitable
    for Work - S01E01 ... Welcome to Murray Hill", "Assassination Classroom:
    The Graduation" beside "...: Graduation". Read as a name, it turned four
    correct alignments into "a different film was shifted without asking" the
    day the first translations landed in the cache, with align.js unchanged.

    So the file it names as its source decides. A source that is not a file
    here - a subtitle read off a page - leaves the imdb id, season and episode
    the sidecar states, which decide when the downloads naming the same three
    agree on one film. When none do, the translation is the only copy of its
    film here and a different film from everything else; when they disagree,
    it gets no opinion.
    """
    source = str(sidecar.get("source_id") or "")
    if source in films and not (sidecars.get(source) or {}).get("generated"):
        return films[source]
    key = _episode_key(sidecar)
    agreed = {
        films[stem]
        for stem, other in sidecars.items()
        if other and not other.get("generated") and _episode_key(other) == key
    }
    if not agreed:
        imdb, season, episode = key
        return f"translated:{imdb}:{season}:{episode}"
    return agreed.pop() if len(agreed) == 1 else NO_OPINION


def _corpus() -> tuple[dict[str, list[int]], dict[str, str | None]]:
    """Cue starts and, beside them, which film each file belongs to."""
    starts: dict[str, list[int]] = {}
    films: dict[str, str | None] = {}
    noted = _noted()
    sidecars: dict[str, dict | None] = {}
    for path in sorted(CACHE.glob("*.srt")):
        times = _starts(path)
        if len(times) < 12:
            continue
        sidecar = None
        beside = path.with_suffix(".json")
        if beside.exists():
            try:
                sidecar = json.loads(beside.read_text("utf-8"))
            except (OSError, ValueError):
                sidecar = None
        starts[path.stem] = times
        sidecars[path.stem] = sidecar
    # A series' imdb id, from any sibling that carries it, so an upload whose
    # sidecar has none - or names the series in another script - is keyed
    # with the rest of the series rather than beside it.
    series_imdb: dict[str, str] = {}
    for sidecar in sidecars.values():
        parsed = EPISODE.match((sidecar or {}).get("movie_name") or "")
        if parsed and (sidecar or {}).get("imdb_id"):
            series_imdb.setdefault(_same(parsed["series"]) or "", str(sidecar["imdb_id"]))  # type: ignore[index]
    for stem, sidecar in sidecars.items():
        films[stem] = _identity(stem, sidecar, noted, series_imdb)
    for stem in _misfiled(sidecars):
        films[stem] = NO_OPINION
    for stem in _partial(starts, films):
        films[stem] = NO_OPINION
    for stem, sidecar in sidecars.items():
        if sidecar and sidecar.get("generated"):
            films[stem] = _translated_from(sidecar, sidecars, films)
    for path in sorted(VIEWER.glob("*.srt")):
        times = _starts(path)
        if len(times) < 12:
            continue
        episode = "S00E01" if "S00E01" in path.name else "S00E02"
        language = "EN" if "-EN" in path.name else "TR"
        # These have no sidecar; the filename is the metadata.
        starts[f"BSG.{episode}-{language}"] = times
        films[f"BSG.{episode}-{language}"] = f"bsg {episode.lower()}"
    return starts, films


def _run(pairs: list[tuple[str, list[int], list[int]]]) -> dict[str, dict]:
    """Drive align.js over named (a, b) pairs; the shape the built cases use."""
    files: dict[str, list[int]] = {}
    named: list[tuple[str, str]] = []
    for name, a, b in pairs:
        files[f"{name}~a"], files[f"{name}~b"] = a, b
        named.append((f"{name}~a", f"{name}~b"))
    answers = _run_files(files, named)
    return {name: answers[f"{name}~a|{name}~b"] for name, _a, _b in pairs}


def _run_files(files: dict[str, list[int]], pairs: list[tuple[str, str]]) -> dict[str, dict]:
    """Drive align.js under node over every pair, the files sent once each.

    Over stdin, not argv, and the files once rather than once per pair. The
    corpus is the live download cache and it grows: at 343 files and 58,653
    pairs the per-pair payload was 843MB of JSON, past V8's string ceiling,
    and node died on the read with `RangeError: Invalid string length` - five
    errors that read as a node 26 problem until the size was measured. Files
    once is 2.5MB.

    And across worker threads, because 58,653 alignments at 10ms each is ten
    minutes on one core; the gate has to stay something that is run.
    """
    script = f"""
    import {{ Worker }} from "node:worker_threads";
    import os from "node:os";
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    const {{ files, pairs }} = JSON.parse(raw);
    const lanes = Math.max(1, Math.min(os.availableParallelism?.() ?? 4, 8, pairs.length));
    // Dynamic imports only: an eval'd worker is CommonJS on one node and a
    // module on another, and a promise chain is the one shape both accept.
    const code = `
      Promise.all([import("node:worker_threads"), import({json.dumps(str(ALIGN_JS))})]).then(([threads]) => {{
        const {{ parentPort, workerData }} = threads;
        const align = globalThis.__ssoAlign;
        const out = {{}};
        for (const [x, y] of workerData.pairs) out[x + "|" + y] = align.align(workerData.files[x], workerData.files[y]);
        parentPort.postMessage(out);
      }});
    `;
    const out = {{}};
    await Promise.all(Array.from({{ length: lanes }}, (_, lane) => new Promise((resolve, reject) => {{
      const mine = pairs.filter((_, index) => index % lanes === lane);
      const worker = new Worker(code, {{ eval: true, workerData: {{ files, pairs: mine }} }});
      worker.on("message", (part) => {{ Object.assign(out, part); resolve(); }});
      worker.on("error", reject);
      worker.on("exit", (status) => {{ if (status !== 0) reject(new Error(`worker exited ${{status}}`)); }});
    }})));
    console.log(JSON.stringify(out));
    """
    done = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps({"files": files, "pairs": [list(pair) for pair in pairs]}),
        capture_output=True,
        text=True,
        check=True,
    )
    answers = json.loads(done.stdout)
    # JSON has no -Infinity. align.js answers a pair with nothing to line up
    # `confidence: -Infinity, reason: "no-match"`, which arrives here as None -
    # and the forced-narrative files that came into the cache on 2026-10-27
    # (122240 and 5086676, Salt: a dozen lines of Russian across a film) give
    # that answer against nearly everything, 328 pairs, which broke the
    # comparison of scores below with a TypeError. Only that answer is
    # restored; any other None stays None and fails where it is used.
    for answer in answers.values():
        if answer.get("confidence") is None and answer.get("reason") == "no-match":
            answer["confidence"] = float("-inf")
    return answers


def _relation(x: str, y: str, films: dict[str, str | None]) -> str:
    # Cuts first: a re-cut pair is also the same film, and the more specific
    # answer is the one that decides what to expect of it. It stays a hand-kept
    # list because no metadata says "this release was cut differently".
    for group in DIFFERENT_CUT:
        if x in group and y in group:
            return "cut"
    here, there = films.get(x), films.get(y)
    # A file whose name cannot be trusted has no relation to anything; see
    # AMBIGUOUS_EPISODES. Not "different", which is the claim that failed.
    if here == NO_OPINION or there == NO_OPINION:
        return "unknown"
    if here and there and here == there:
        return "same"
    return "different"


@pytest.fixture(scope="module")
def corpus() -> tuple[dict[str, list[int]], dict[str, str | None]]:
    return _corpus()


@pytest.fixture(scope="module")
def films(corpus) -> dict[str, str | None]:
    return corpus[1]


@pytest.fixture(scope="module")
def verdicts(corpus, request: pytest.FixtureRequest) -> dict[str, dict]:
    """Every pair of the corpus, aligned. Minutes: 343 files are 58,653 pairs
    at 10ms each, spread over the cores. Skipped under `-m "not corpus"`."""
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    files = corpus[0]
    if len(files) < 6:
        pytest.skip("not enough subtitle files in the repository to judge the gate")
    return _verdicts_kept(files, request.config.cache.mkdir("align-verdicts"))


def _verdicts_kept(files: dict[str, list[int]], kept: Path) -> dict[str, dict]:
    """Every pair's answer, aligning only the pairs not answered before.

    At 500 files the whole corpus is 124,750 pairs and took 20 minutes on a
    busy machine (2026-11-29), which is how a gate stops being run: it was not
    run between 10 and 29 November and had gone red in the meantime.
    An answer depends on align.js and on the two files' cue starts and on
    nothing else, so it is kept under a digest of align.js, each file beside a
    digest of its starts, and a pair is aligned again only when one of the
    three has changed. An edit to align.js therefore still costs the whole run,
    which is the run that edit needs.
    """
    version = hashlib.sha256(ALIGN_JS.read_bytes()).hexdigest()[:16]
    marks = {stem: hashlib.sha256(json.dumps(times).encode()).hexdigest()[:16] for stem, times in files.items()}
    store = kept / f"{version}.json"
    try:
        was = json.loads(store.read_text("utf-8"))
    except (OSError, ValueError):
        was = {"marks": {}, "answers": {}}
    same = {stem for stem, mark in marks.items() if was["marks"].get(stem) == mark}
    answers: dict[str, dict] = {}
    missing: list[tuple[str, str]] = []
    for x, y in combinations(sorted(files), 2):
        answer = was["answers"].get(f"{x}|{y}") if x in same and y in same else None
        if answer is None:
            missing.append((x, y))
        else:
            answers[f"{x}|{y}"] = answer
    if missing:
        answers.update(_run_files(files, missing))
        for other in kept.glob("*.json"):
            other.unlink()  # one align.js at a time; the last one's answers are of no use
        store.write_text(json.dumps({"marks": marks, "answers": answers}), "utf-8")
    return answers


def test_every_file_says_what_it_is(films: dict[str, str | None]) -> None:
    """The guard the previous version did not have.

    Relations are derived, so a file with no derivable identity has no relation
    to anything - and the rule that everything unrelated is a different film
    then makes it a wrong answer waiting to happen, against every other file in
    the corpus. That is what happened: the corpus is the live download cache,
    it grew, and the failures pointed at the aligner.

    Failing here instead names the file and says what to do about it, which is
    one line in NO_METADATA.
    """
    if not films:
        # Both directories are gitignored, so a fresh clone has neither, and
        # "every file says what it is" over no files would pass having checked
        # nothing.
        pytest.skip(
            "no subtitle corpus: subtitle-daemon/cache/subtitles and srt-viewer/subtitles are absent"
        )
    nameless = sorted(name for name, film in films.items() if not film)
    assert not nameless, (
        f"no identity for {nameless} - add each to NO_METADATA with the film "
        "it belongs to, or the pairs it forms are judged as different films"
    )


# What the corpus can actually be lined up. Measured over 1431 pairs - 42 the
# same film, 1387 different, 2 re-cut - with 25 of the 42 applied on their own.
#
# Not all 42 can be, and the reason is content rather than arithmetic: The
# Americans burns English subtitles into the picture for the Russian dialogue,
# so the English .srt is silent through scenes the Turkish one translates.
# Four season-two pairs score below zero because of it, and refusing them is
# the honest answer. A floor rather than a target: it notices a change that
# makes the aligner meeker, without demanding it match files that do not.
APPLIED_SHARE_FLOOR = 0.5

# Wrong pairs the aligner is willing to OFFER, as a share of the different-film
# pairs it was shown.
#
# It was a count - one, out of the 1387 different-film pairs the corpus had when
# it was written - and a count over a corpus that grows is a ratchet that
# tightens on its own. Adding thirty-six files took the pairs to 3925 and adding
# six more to 4557, and each of those additions was mostly more episodes of one
# television series, which is precisely the material that produces a near miss:
# same cast, same show, same subtitler, a different hour of film. Three wrong
# offers now, and the algorithm has not changed.
#
# So the bound is a rate rather than a count. That was right and the NUMBER was
# still wrong, because 0.00066 was three events. A count of three has a 95 per
# cent interval of roughly 0.6 to 8.8 events, which is a rate anywhere between
# 0.00014 and 0.0019 - an error bar four times wider than the value it was
# quoting, and a bound set at the point estimate of it fails the first time the
# corpus is big enough to measure anything.
#
# When the ceiling was set (2026-08-16) the corpus was 178 files and 15470
# different-film pairs, and 16 of them were offered: 0.00103. Sixteen events
# have a 95 per cent upper bound near 26, so the ceiling was 26 of 15470, and a
# genuine regression would have had to nearly double the rate to trip it.
#
# Measured on 2026-10-13, with align.js unchanged since 2026-09-06: 367 files,
# 60,638 different-film pairs, 101 of them offered, 0.00167. The ceiling is 109
# of those pairs, so the test passes, but the headroom above is gone: 101
# events have a 95 per cent interval of about 82 to 123, a rate of 0.00136 to
# 0.00202, which contains the ceiling. Treated as Poisson, as the figures
# above are, a count at the measured rate exceeds 109 about one time in five
# with nothing changed. One file carries a fifth of the count: 414314, Legally
# Blonde 2, whose cues sit on a 1001ms grid (see test_the_gap_is_still_a_gap),
# is in 20 of the 101. The other 81 are 0.00134 of the 60,289 pairs without it.
#
# Every one of the 101 is an OFFER at confidence 3.50 to 12.13, which the
# reader accepts or ignores. Nothing is applied; the assertion above holds that
# separately and exhaustively, and it is the one with no headroom in it.
#
# Measured on 2026-11-29 (align.js last changed on 2026-10-23, in which short
# acts are kept): 500 files, 113,042 different-film pairs, 219 of them offered,
# 0.00194, over the ceiling of 0.0018 that the paragraph above said had no
# headroom left. Three things were checked before the number moved.
#
# The labels are right. Every one of the 219 is two programmes that really are
# different; the clusters that looked like one programme filed twice (three
# Dark City files against The Fugitive at -101.5 seconds) are one chance
# agreement counted once for each copy of a film.
#
# The aligner gives the same rate on the same material. Over the 363 files
# dated before 14 October, 99 of 59,250 pairs are offered, 0.00167, the
# figure measured on the 13th. The rise is in the 137 files added since:
# 94 of 45,672 pairs with one of them, 0.00206, and 26 of 8,120 between two
# of them, 0.00320. So it is the corpus that moved, as it did in August.
#
# The count is not 219 independent events, which is what a Poisson interval
# assumes. They fall on 155 pairs of programmes - 118 once, 37 more than once,
# one seven times - because the cache holds several files of one film and a
# chance agreement with one is an agreement with all of them. Treating a pair
# of programmes as the event, the standard deviation of the count is 21.0
# where Poisson gives 14.8, and the 95 per cent upper bound is 260 pairs. The
# ceiling is that: 260 of 113,042. Three files are in 50 of the 219: 414314 as
# before (22), 3139929, The Alibi (14) and 6638608, Proxima (14); without them
# the rate is 169 of 111,618, 0.00151.
#
# What this bound cannot do is worth knowing before trusting it: it has now
# followed the corpus up twice with the algorithm standing still, so it
# notices a change that makes wrong offers about a fifth more common and
# nothing smaller. `bench/align/regress.mjs --before HEAD` is the check that
# puts one aligner against another pair by pair.
#
# Lower it when the algorithm improves. Raising it needs the same thing this
# raise had: the event count it rests on, and what the interval around that
# count actually permits.
WRONG_OFFER_RATE_CEILING = 0.0023


@pytest.mark.corpus
def test_the_same_film_is_usually_lined_up(
    verdicts: dict[str, dict], films: dict[str, str | None]
) -> None:
    """Recall, stated as a floor because perfect recall is not available.

    This asserted every same-film pair was recognised while the corpus was four
    hand-named groups, all of them easy. Over the whole cache that is simply
    untrue, and the four it is untrue for are documented above.
    """
    same = [
        answer
        for name, answer in verdicts.items()
        if _relation(*name.split("|"), films) == "same"
    ]
    assert same, "the corpus has no same-film pairs left to judge"
    applied = [a for a in same if a.get("verdict") == "apply"]
    share = len(applied) / len(same)
    assert share >= APPLIED_SHARE_FLOOR, (
        f"only {len(applied)} of {len(same)} same-film pairs were applied "
        f"({share:.0%}, floor {APPLIED_SHARE_FLOOR:.0%})"
    )


@pytest.mark.corpus
def test_a_different_film_is_refused(
    verdicts: dict[str, dict], films: dict[str, str | None]
) -> None:
    """The half that matters, in the two strengths the aligner answers in.

    An aligner that always returns a number is worse than none: the number it
    gives for two unrelated films is confident and wrong, and a subtitle
    silently shifted by twenty seconds is harder to diagnose than one nobody
    touched.

    APPLY is the one that must be exhaustively clean, because nobody is asked.
    Measured over 1387 different-film pairs: none. OFFER is shown to the reader
    with a shift they can undo, so one wrong candidate there costs a glance
    rather than a broken film - but it is still wrong, and left uncounted it
    would grow. `3629320|3629444` is The Americans S02E02 against S02E01, both
    Turkish, offered at confidence 3.87 with a 25.9 second shift. The ceiling
    holds that at what it is.
    """
    applied = {
        name: (answer["confidence"], answer.get("shiftMs"))
        for name, answer in verdicts.items()
        if _relation(*name.split("|"), films) == "different"
        and answer.get("verdict") == "apply"
    }
    assert not applied, f"a different film was shifted without asking: {applied}"

    different = [
        name for name in verdicts if _relation(*name.split("|"), films) == "different"
    ]
    offered = {
        name: (verdicts[name]["confidence"], verdicts[name].get("shiftMs"))
        for name in different
        if verdicts[name]["ok"]
    }
    rate = len(offered) / max(1, len(different))
    assert rate <= WRONG_OFFER_RATE_CEILING, (
        f"{len(offered)} of {len(different)} different-film pairs were offered "
        f"({rate:.5f}), ceiling is {WRONG_OFFER_RATE_CEILING}: {offered}"
    )


@pytest.mark.corpus
def test_the_gap_is_still_a_gap(
    verdicts: dict[str, dict], films: dict[str, str | None]
) -> None:
    """One assertion guarding every constant in the aligner at once.

    Bin width, tolerance, search range, the rate list, the Bonferroni
    correction - change any of them and this is what notices.

    The gap is measured at the boundary where the extension acts on its own,
    which is not the same boundary this once used. Comparing the worst same-film
    pair against the best different-film pair says the two halves overlap, and
    over the whole cache they genuinely do. Measured on 2026-10-13 over 367
    files and 67,161 pairs: the worst genuine pair scores -2.03 and is refused,
    the best wrong one 12.13 and is only offered. The overlap costs a question,
    not a broken film.

    What must not overlap is the band where nobody is asked. Same date: the
    least confident pair the aligner applies by itself scores 15.14, and the
    best a wrong pair manages anywhere in the corpus is 12.13. A factor of 1.25,
    where it was six (23.17 against 3.87) when this was written on 2026-08-13,
    and it is that margin every constant here is really guarding.

    The 12.13 is 1235801|414314, Overboard against Legally Blonde 2, and it is
    above AUTO; only AUTO_MIN_COVERAGE keeps it an offer (coverage 0.255
    against 0.28). 414314's cue starts sit on a 1001ms grid - 67% of its gaps
    are whole multiples of it, against a corpus median of 4% - and its matches
    against an unrelated file rise and fall with that period, from 82 to
    268, so the shift search lands on a crest that the binomial chance level in
    align.js does not allow for. 414314 is in 20 of the 101 wrong offers. Without
    it the best wrong pair is 6.20.

    Measured again on 2026-11-10 over 500 files and 124,750 pairs: the least
    confident pair applied by itself still scores 15.14, and the best wrong
    one 13.91 - 414314 again, against the third CD of a Turkish Revolutions,
    offered at coverage 0.248. A factor of 1.09. Between the two dates the
    corpus gained the files _partial and _misfiled keep out, and until they
    were kept out this failed both ways at once: a Salt forced file applied
    at 9.12, and a no-match answer arriving as None.
    """
    applied, different = [], []
    for name, answer in verdicts.items():
        where = _relation(*name.split("|"), films)
        if where == "same" and answer.get("verdict") == "apply":
            applied.append(answer["confidence"])
        elif where == "different":
            different.append(answer["confidence"])

    assert applied and different, "the corpus lost one side of the comparison"
    assert max(different) < min(applied), (
        f"a wrong pair scored {max(different)}, into the band where shifts are "
        f"applied without asking - the weakest of those scores {min(applied)}"
    )


@pytest.mark.corpus
def test_every_silent_application_pairs_better_than_chance(
    verdicts: dict[str, dict],
) -> None:
    """A shift is only applied without asking when the files really agree.

    Confidence alone cannot carry this. It answers "how surprised should I be
    that this many cues line up", and on a thousand-cue file a thin excess over
    chance, spread across the whole film, clears the auto threshold on sheer
    length. Coverage is the direct measure of the excess, and for these cue
    densities chance is about 0.21.

    Guarding the constant here rather than only in align.js, because the number
    is a claim about this corpus and this is where the corpus lives.
    """
    thin = {
        name: (answer["confidence"], answer["coverage"])
        for name, answer in verdicts.items()
        if answer.get("verdict") == "apply" and answer["coverage"] < 0.28
    }
    assert not thin, f"applied a shift that paired barely better than chance: {thin}"


def _blank_scenes(times: list[int], scenes: int, share: float) -> list[int]:
    """Remove contiguous stretches, the way a burned-in scene removes them.

    Not random thinning: what the reported case has is whole scenes present in
    one language and absent from the other, which costs the true peak a block
    of its votes rather than a scattering of them.
    """
    span = times[-1] - times[0]
    width = (span * share) / scenes
    holes = [
        (times[0] + span * ((n + 0.5) / scenes) - width / 2,
         times[0] + span * ((n + 0.5) / scenes) + width / 2)
        for n in range(scenes)
    ]
    return [t for t in times if not any(lo <= t <= hi for lo, hi in holes)]


def test_a_language_that_subtitles_more_scenes_does_not_cause_a_wrong_shift() -> None:
    """The Americans, season two, and the reason this test exists.

    The show burns English subtitles into the picture for the Russian dialogue,
    so the English .srt is SILENT through those scenes while the Turkish .srt
    keeps translating them. Both files are the same episode; one of them simply
    has nothing to say for minutes at a time.

    Blanking those scenes out of the English file takes votes away from the
    true offset, and a competing peak 3.4 seconds away wins. Before the
    coverage gate this came back verdict "apply" at confidence 8.33 to 9.87 -
    so the subtitle was silently moved three and a half seconds and announced
    as lined up, which reads as the file being wrong rather than the alignment.

    The assertion is not "it must find the right answer". With a quarter of the
    dialogue missing it may honestly fail. It is that it must never APPLY a
    wrong one on its own.
    """
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    english = CACHE / "12574865.srt"
    turkish = CACHE / "3637542.srt"
    if not english.exists() or not turkish.exists():
        pytest.skip("The Americans S01E01 is not in the cache")

    a, b = _starts(english), _starts(turkish)
    truth = _run([("truth", a, b)])["truth"]
    assert truth["ok"], "the untouched pair should still be recognised"

    cases = [
        (f"{int(share * 100)}pc-over-{scenes}", _blank_scenes(a, scenes, share), b)
        for share in (0.10, 0.15, 0.20, 0.25, 0.30)
        for scenes in (3, 5, 8)
    ]
    wrong = {}
    for name, answer in _run(cases).items():
        if answer.get("verdict") != "apply":
            continue
        off = abs(answer["shiftMs"] - truth["shiftMs"])
        if off > 1000:
            wrong[name] = (off, answer["confidence"], answer["coverage"])

    assert not wrong, (
        "applied a shift far from the truth for a pair whose languages cover "
        f"different scenes: {wrong} (the truth is {truth['shiftMs']}ms)"
    )


@pytest.mark.corpus
def test_a_different_cut_is_declined(verdicts: dict[str, dict]) -> None:
    """Same episode, but re-cut - and no single offset can fix it.

    3637194 against 12574865 diverges from about +1.3s at the start to +21s at
    the end. There is no offset and no rate that lines these up, so the honest
    answer is to refuse.
    """
    for group in DIFFERENT_CUT:
        x, y = sorted(group)
        answer = verdicts.get(f"{x}|{y}")
        if answer is None:
            pytest.skip(f"{x} or {y} is not in the cache")
        assert not answer["ok"], (
            f"claimed a {answer['shiftMs']}ms answer for a different cut "
            f"(confidence {answer['confidence']})"
        )


# Gaps bigger than the old three-minute search window. A subtitle timed for a
# broadcast cut with a "previously on" recap the other file has never heard of
# lands out here, and so does one whose clock simply starts somewhere else.
WIDE_SHIFTS_MS = [181_000, 185_000, 240_000, 600_000, 1_200_000]


@pytest.fixture(scope="module")
def wide_verdicts() -> dict[str, dict]:
    """One known-good pair, moved further and further apart."""
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    files, _ = _corpus()
    a = files.get("BSG.S00E01-EN")
    b = files.get("BSG.S00E01-TR")
    if not a or not b:
        pytest.skip("the English/Turkish pair is not in the repository")
    pairs = [(str(shift), a, [t + shift for t in b]) for shift in WIDE_SHIFTS_MS]
    # The same pair against a different episode, moved the same way: the wider
    # search must not start saying yes to those.
    other = files.get("BSG.S00E02-EN")
    if other:
        pairs += [(f"wrong-{shift}", a, [t + shift for t in other]) for shift in WIDE_SHIFTS_MS]
    return _run(pairs)


def test_a_gap_wider_than_the_search_window_is_still_found(wide_verdicts: dict[str, dict]) -> None:
    """Beyond the window the aligner was not less sure, it was not looking.

    Measured before the second pass was added: the same pair shifted 240s came
    back refused with confidence 0.53 and a nonsense shift, and the reader was
    told the two files were different films. Worse, at 185s - five seconds past
    the edge - it came back ACCEPTED, verdict "offer", with the shift 5.18
    seconds wrong, which is one click from being applied.
    """
    for shift in WIDE_SHIFTS_MS:
        answer = wide_verdicts[str(shift)]
        assert answer["ok"], f"a {shift}ms gap was refused: confidence {answer['confidence']}"
        error = abs(answer["shiftMs"] - shift)
        # A cue is cued to the tenth of a second; anything under a bin width is
        # the same answer.
        assert error <= 100, f"a {shift}ms gap was reported as {answer['shiftMs']}ms"


def test_the_wider_search_does_not_start_accepting_other_episodes(
    wide_verdicts: dict[str, dict],
) -> None:
    """The cost side of the second pass, asserted rather than assumed.

    Widening a search is not free: every extra second of range is another place
    an unrelated pair can find a coincidental peak. What pays for it is the
    hypothesis count in score(), which is proportional to the window - so a
    match found out there has to clear a higher bar. Measured, a different
    episode scores -0.29 through the wide pass against -0.26 through the narrow
    one: harder to accept, not easier.
    """
    accepted = {
        name: (answer["confidence"], answer.get("shiftMs"))
        for name, answer in wide_verdicts.items()
        if name.startswith("wrong-") and answer["ok"]
    }
    assert not accepted, f"a different episode was accepted by the wide search: {accepted}"


# --- acts -------------------------------------------------------------------
#
# Two releases of one broadcast episode keep different amounts of black around
# the advertising breaks, so they agree within an act and jump between them.
# Measured over 41 such pairs in bench/align: one shift puts a median of 50 per
# cent of the film inside 250ms, and per-act offsets put 90 per cent there.
# `alignSteps` is what finds the acts.
#
# The staircase used here is the one measured on The Americans S02E09 from cue
# text, in bench/align/shapes.mjs: six acts, breaking at 2:55, 9:04, 19:12,
# 28:33 and 36:19, each a few seconds further out than the last.
STAIRCASE = [
    (0, 1000),
    (175_000, 5300),
    (544_000, 11850),
    (1_152_000, 18810),
    (1_713_000, 24780),
    (2_179_000, 30570),
]


def _staircase(times: list[int], steps: list[tuple[int, int]]) -> list[int]:
    def offset(at: int) -> int:
        found = steps[0][1]
        for start, value in steps:
            if at >= start:
                found = value
        return found

    return [t + offset(t) for t in times]


def _run_steps(pairs: list[tuple[str, list[int], list[int]]]) -> dict[str, dict]:
    """Drive align.js's alignSteps under node, the same way _run drives align."""
    script = f"""
    await import({json.dumps(str(ALIGN_JS))});
    const align = globalThis.__ssoAlign;
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    const out = {{}};
    for (const [name, a, b] of JSON.parse(raw)) {{
      const answer = align.alignSteps(a, b);
      const map = (x) => {{
        let offset = answer.steps ? answer.steps[0].offsetMs : 0;
        for (const step of answer.steps || []) if (x >= step.fromMs) offset = step.offsetMs;
        return answer.rate * x + answer.shiftMs + offset;
      }};
      out[name] = {{
        ok: answer.ok, verdict: answer.verdict, rate: answer.rate,
        shiftMs: answer.shiftMs, steps: answer.steps,
        mapped: answer.ok ? a.map(map) : null,
      }};
    }}
    console.log(JSON.stringify(out));
    """
    done = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps([[name, a, b] for name, a, b in pairs]),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(done.stdout)


def _longest(corpus) -> list[int]:
    files = corpus[0]
    return max(files.values(), key=len, default=[])


def test_a_staircase_is_walked_up_one_act_at_a_time(corpus) -> None:
    """The case a single shift cannot answer, with the answer known exactly.

    Built rather than found, because the point is to know the truth to the
    millisecond: one real subtitle, and a copy of it moved by the six-act
    staircase measured on The Americans S02E09. Every cue's correct position is
    then arithmetic, and any error is the aligner's.
    """
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    times = _longest(corpus)
    if len(times) < 400 or times[-1] < 2_400_000:
        pytest.skip("no subtitle long enough to carry a six-act staircase")
    moved = _staircase(times, STAIRCASE)
    answer = _run_steps([("stepped", times, moved)])["stepped"]

    assert answer["ok"], "a copy of a file moved by a staircase was refused"
    assert answer["steps"] is not None
    assert len(answer["steps"]) >= 5, (
        f"a six-act staircase came back as {len(answer['steps'])} acts: {answer['steps']}"
    )
    errors = sorted(abs(got - want) for got, want in zip(answer["mapped"], moved))
    inside = sum(1 for e in errors if e <= 250) / len(errors)
    assert inside >= 0.9, (
        f"only {inside:.1%} of the film landed inside 250ms; "
        f"median error {errors[len(errors) // 2]}ms, worst {errors[-1]}ms"
    )


def test_a_short_act_between_two_inserts_is_kept(corpus) -> None:
    """Two inserts close together, which is what a director's cut does.

    Zodiac's director's cut against a theatrical-cut subtitle: 14.3 seconds
    inserted at 45:26 and another 16.1 at 46:33, so for 67 seconds the file
    sits 14.3 seconds out and after that 30.4. The windows found that act and
    pruning dropped it, because the bar was 2% of the film's cues - more than
    such an act holds - and the Turkish lines ran 14 seconds early there.

    100 seconds here rather than 67, because an act that holds only one window
    centre is merged before pruning ever sees it (the known limit beside
    joinTrivial), and whether a 67-second act holds one or two depends on
    where the grid falls. The files it was reported on are the next test.
    """
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    times = _longest(corpus)
    if len(times) < 1500 or times[-1] < 5_000_000:
        pytest.skip("no subtitle long enough for the film-wide bar to exceed a short act")
    join = times[len(times) * 2 // 5]
    steps = [(0, 0), (join, 14300), (join + 100_000, 30400)]
    moved = _staircase(times, steps)
    answer = _run_steps([("director's cut", times, moved)])["director's cut"]

    assert answer["ok"], "a copy moved by two inserts was refused"
    errors = [abs(got - want) for got, want, t in zip(answer["mapped"], moved, times) if join <= t < join + 100_000]
    landed = sum(1 for e in errors if e <= 250)
    assert landed >= len(errors) * 0.8, (
        f"{landed} of the {len(errors)} lines in the 100-second act landed inside 250ms; "
        f"acts came back as {answer['steps']}"
    )


ZODIAC = {"en": "3450605", "tr": ["926868", "3441190"]}


def test_zodiacs_short_act_is_found_on_the_files_it_was_reported_on() -> None:
    """The reported case itself, when its files are in the download cache.

    The English file is timed to the director's cut and both Turkish ones to
    the theatrical cut. Measured window by window on 2026-10-23, the Turkish
    sits 14.3 seconds further out from 45:26 to 46:33 and 30.4 after; the
    plan the extension applied had no act there.
    """
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    paths = [CACHE / f"{ZODIAC['en']}.srt"] + [CACHE / f"{t}.srt" for t in ZODIAC["tr"]]
    if not all(p.exists() for p in paths):
        pytest.skip("the Zodiac subtitles are not in this cache")
    en = _starts(paths[0])
    pairs = [(t, en, _starts(p)) for t, p in zip(ZODIAC["tr"], paths[1:])]
    for name, answer in _run_steps(pairs).items():
        assert answer["verdict"] == "apply", f"{name}: {answer['verdict']}"
        found = [s for s in answer["steps"] if 2_700_000 <= s["fromMs"] <= 2_760_000]
        assert found and abs(found[0]["offsetMs"] + 14_300) <= 300, (
            f"{name}: no act at 45:26 about 14.3s out; acts were {answer['steps']}"
        )


def test_a_file_that_needs_one_shift_is_given_one_act(corpus) -> None:
    """The control, and the reason the rest of it is worth anything.

    A method free to invent acts will always fit better, so "it found six acts
    in a six-act staircase" says nothing until the same method has been shown
    finding ONE where there is one. An invented break is worse than the problem
    it solves: it moves lines that were already in the right place, on a
    subtitle the reader had no complaint about.

    Measured on the corpus rather than only here: over 75 pairs whose truth is
    a single shift and 16 whose truth is a single rate, it returns one act every
    time. bench/align/regress.mjs is the standing version of this check.
    """
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    times = _longest(corpus)
    if len(times) < 200:
        pytest.skip("no subtitle long enough to judge")
    pairs = [(str(shift), times, [t + shift for t in times]) for shift in (0, 2500, -8000)]
    answers = _run_steps(pairs)
    for shift, answer in answers.items():
        assert answer["ok"], f"a copy shifted {shift}ms was refused"
        assert len(answer["steps"]) == 1, (
            f"a copy shifted {shift}ms - one shift, no acts - came back as "
            f"{len(answer['steps'])} acts: {answer['steps']}"
        )
        errors = [abs(got - (t + int(shift))) for got, t in zip(answer["mapped"], times)]
        assert max(errors) <= 100, f"a {shift}ms shift was reported {max(errors)}ms out"
