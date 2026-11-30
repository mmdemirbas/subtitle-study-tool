"""On-disk cache for downloaded subtitles.

This exists for quota reasons, not speed. A free OpenSubtitles account gets
around 10 downloads per day; re-fetching a subtitle because a tab was reloaded
would burn that in an evening. Once a file_id has been downloaded it is served
from disk forever and never counted against the quota again.

Searches are cached too, with a short TTL, because they are unlimited but slow
enough to be worth not repeating while the user nudges a title around.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from . import titles

SEARCH_TTL_SECONDS = 6 * 60 * 60

# Which titles the index holds for some words changes slowly, and an IMDb id
# never does. From the running log to 2026-11-29: 51 of 138 searches that
# asked /features asked words already asked, 48 within a week, at 331ms for
# the median one and 1.1s at the 90th percentile.
FEATURES_TTL_SECONDS = 7 * 24 * 60 * 60

# Bump when the shape or the derivation of cached search results changes -
# parsing, scoring, ranking, filtering. Cached entries hold *processed* results,
# so without this a change to any of that stays invisible for the TTL and the
# daemon keeps serving answers computed by the previous version. Downloaded
# subtitle files are not versioned: those are raw bytes and never go stale.
SEARCH_SCHEMA_VERSION = 7


def _replace(path: Path, payload: bytes) -> None:
    """Write a file that is either the old one or the new one, never half.

    A reader here is another thread of this daemon or the person looking at the
    cache directory, and both of them see a rename rather than a growing file.
    The temporary name sits in the same directory so the rename stays on one
    filesystem, which is what makes it atomic.
    """
    # A name of this thread's own. Under one shared name two requests storing
    # the same entry at once - the next episode warmed while this one is
    # searched - wrote the same temporary file, the first rename took it, and
    # the second raised FileNotFoundError out of /search.
    temporary = path.with_name(f"{path.name}.{os.getpid()}-{threading.get_ident()}.writing")
    temporary.write_bytes(payload)
    os.replace(temporary, path)


@dataclass(frozen=True)
class CachedSubtitle:
    """A subtitle already on disk."""

    file_id: int
    path: Path
    meta: dict[str, object]

    def read_bytes(self) -> bytes:
        return self.path.read_bytes()

    def episode(self) -> tuple[int, int] | None:
        """Which episode this is, if it is one.

        Stated in the sidecar when the download recorded it, and otherwise read
        out of the names the uploader gave the file - "Monk - S01E07 Mr. Monk
        and the Other Woman" - because 322 files were on disk before anything
        recorded the numbers, and every one of them still says which episode it
        is in its own name. The stated pair wins when both exist: a name is
        the uploader's claim and the numbers are what the search asked for.
        """
        season, episode = self.meta.get("season"), self.meta.get("episode")
        if isinstance(season, int) and isinstance(episode, int):
            return season, episode
        for name in (self.meta.get("movie_name"), self.meta.get("release")):
            guessed = titles.guess(str(name or ""))
            if guessed.season is not None and guessed.episode is not None:
                return guessed.season, guessed.episode
        return None


class Cache:
    """Files on disk plus small JSON sidecars. No database; nothing needs one."""

    def __init__(self, root: Path) -> None:
        self._subtitles = root / "subtitles"
        self._searches = root / "searches"
        self._subtitles.mkdir(parents=True, exist_ok=True)
        self._searches.mkdir(parents=True, exist_ok=True)
        # Parsed sidecars by file name, with the (mtime, size) they were read at.
        self._sidecars: dict[str, tuple[int, int, dict[str, object]]] = {}

    # --- subtitles ----------------------------------------------------------

    def get_subtitle(self, file_id: int) -> CachedSubtitle | None:
        path = self._subtitle_path(file_id)
        meta_path = path.with_suffix(".json")
        if not path.exists() or not meta_path.exists():
            return None
        return CachedSubtitle(
            file_id=file_id,
            path=path,
            meta=json.loads(meta_path.read_text()),
        )

    def put_subtitle(self, file_id: int, raw: bytes, meta: dict[str, object]) -> CachedSubtitle:
        path = self._subtitle_path(file_id)
        meta = {**meta, "cached_at": time.time(), "sha256": hashlib.sha256(raw).hexdigest()}
        # The subtitle first and its metadata second, each of them appearing
        # whole or not at all. get_subtitle needs both files to call something
        # cached, so an interrupted write leaves a download to be made again -
        # which is the safe half of the quota. Written in place, a torn .srt is
        # a subtitle that is served, and a torn .json is a ValueError out of
        # every endpoint that lists what is held.
        _replace(path, raw)
        _replace(path.with_suffix(".json"),
                 json.dumps(meta, ensure_ascii=False, indent=2).encode("utf-8"))
        return CachedSubtitle(file_id=file_id, path=path, meta=meta)

    def find_for_title(self, imdb_id: str | None, languages: tuple[str, ...]) -> CachedSubtitle | None:
        """A subtitle already on disk for this title, in the best language.

        This is the part that actually protects the quota. Keying only on
        file_id stops a *repeat* download of the same upload, but the same film
        is on OpenSubtitles many times over, and a later search ranking a
        different upload first would spend a download on a subtitle we
        effectively already have.
        """
        if not imdb_id:
            return None

        candidates = [
            item for item in self.list_subtitles() if str(item.meta.get("imdb_id") or "") == imdb_id
        ]
        if not candidates:
            return None

        def rank(item: CachedSubtitle) -> tuple[int, float]:
            language = str(item.meta.get("language") or "")
            position = languages.index(language) if language in languages else len(languages)
            return (position, -float(item.meta.get("cached_at", 0)))

        return min(candidates, key=rank)

    def latest_episode(self, imdb_id: str | None) -> tuple[int, int] | None:
        """The furthest episode of a series held on disk, in any language.

        A series page that does not say which episode is playing is the case
        this answers: Prime Video plays an episode in place on the show's own
        page and nothing on it names the episode. What the disk knows is which
        episodes have already been fetched for this show - and a viewer who
        fetched S01E02 last time is, more often than not, watching S01E03 now.
        """
        if not imdb_id:
            return None
        held = [
            pair
            for item in self.list_subtitles()
            if str(item.meta.get("imdb_id") or "") == imdb_id
            if (pair := item.episode()) is not None
        ]
        return max(held) if held else None

    def find_by_content(self, digest: str) -> CachedSubtitle | None:
        """An existing file with identical bytes, under any file_id."""
        return next(
            (item for item in self.list_subtitles() if item.meta.get("sha256") == digest),
            None,
        )

    def delete_subtitle(self, file_id: int) -> bool:
        """Remove a subtitle and its sidecar. False if it was not there."""
        path = self._subtitle_path(file_id)
        meta_path = path.with_suffix(".json")
        existed = path.exists() or meta_path.exists()
        path.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)
        return existed

    def clear_subtitles(self) -> int:
        """Remove every downloaded subtitle. Returns how many went."""
        removed = 0
        for item in self.list_subtitles():
            if self.delete_subtitle(item.file_id):
                removed += 1
        return removed

    def clear_searches(self) -> int:
        """Forget cached search results, so the next search asks upstream.

        Separate from clearing subtitles: searching is free and unlimited,
        downloading is neither. Wanting a fresh search is not wanting to spend
        the day's quota again.
        """
        removed = 0
        for path in self._searches.glob("*.json"):
            path.unlink(missing_ok=True)
            removed += 1
        return removed

    def list_subtitles(self) -> list[CachedSubtitle]:
        """Everything held, newest first.

        Only a sidecar that changed since the last listing is opened again.
        Every health check lists, and so does a search, four times over: with
        500 files held that was 500 files opened and parsed each time, 27ms
        with the disk cache warm, in front of a probe the extension gives up on
        after three seconds. A directory read and a stat each is 1 to 3ms.
        """
        with os.scandir(self._subtitles) as entries:
            held = {entry.name: entry for entry in entries}
        seen: dict[str, tuple[int, int, dict[str, object]]] = {}
        found: list[CachedSubtitle] = []
        for name, entry in held.items():
            stem = name.removesuffix(".json")
            # A name that is not a file_id is skipped rather than raised on.
            # This directory is also where a stray file lands, and one of those
            # used to take out every endpoint that lists what is held.
            if stem == name or not stem.isdigit() or f"{stem}.srt" not in held:
                continue
            try:
                stat = entry.stat()
                was = self._sidecars.get(name)
                if was is not None and was[:2] == (stat.st_mtime_ns, stat.st_size):
                    meta = was[2]
                else:
                    meta = json.loads(Path(entry.path).read_text())
            except FileNotFoundError:
                continue  # deleted between the listing and here
            seen[name] = (stat.st_mtime_ns, stat.st_size, meta)
            found.append(
                CachedSubtitle(
                    file_id=int(stem),
                    path=self._subtitles / f"{stem}.srt",
                    meta=dict(meta),
                )
            )
        # Replaced whole, never edited: the server answers on several threads.
        self._sidecars = seen
        found.sort(key=lambda item: float(item.meta.get("cached_at", 0)), reverse=True)
        return found

    # --- searches -----------------------------------------------------------

    def get_search(self, key: str) -> dict[str, object] | None:
        """The cached search envelope, or None if absent or stale.

        Returns the whole envelope rather than only the rows: the confidence
        flags alongside them are conclusions about that result set and have to
        survive a replay with it.
        """
        envelope = self._read_fresh(self._search_path(key), SEARCH_TTL_SECONDS)
        return envelope if isinstance(envelope, dict) else None

    def get_features(
        self, query: str, *, within: float = FEATURES_TTL_SECONDS
    ) -> list[dict[str, object]] | None:
        """The title index's entries for these words, or None if not held.

        `within` asks for a younger answer than the week one is kept for.
        """
        rows = self._read_fresh(self._features_path(query), within)
        return rows if isinstance(rows, list) else None

    def put_features(self, query: str, rows: list[dict[str, object]]) -> None:
        _replace(self._features_path(query),
                 json.dumps({"at": time.time(), "envelope": rows},
                            ensure_ascii=False).encode("utf-8"))

    def _read_fresh(self, path: Path, ttl: float) -> object:
        if not path.exists():
            return None
        try:
            payload = json.loads(path.read_text())
        except (OSError, ValueError):
            # A half-written or hand-edited entry is a miss. It used to be a
            # ValueError out of /search, and the entry stayed there answering
            # every later search for the same title the same way.
            return None
        if not isinstance(payload, dict) or time.time() - payload.get("at", 0) > ttl:
            return None
        return payload.get("envelope")

    def put_search(self, key: str, envelope: dict[str, object]) -> None:
        path = self._search_path(key)
        _replace(path, json.dumps({"at": time.time(), "envelope": envelope},
                                  ensure_ascii=False).encode("utf-8"))

    def _search_path(self, key: str) -> Path:
        return self._searches / f"v{SEARCH_SCHEMA_VERSION}-{key}.json"

    def _features_path(self, query: str) -> Path:
        # Beside the searches, so forgetting cached searches forgets these too.
        digest = hashlib.sha256(query.strip().lower().encode("utf-8")).hexdigest()[:16]
        return self._searches / f"v{SEARCH_SCHEMA_VERSION}-features-{digest}.json"

    def _subtitle_path(self, file_id: int) -> Path:
        return self._subtitles / f"{file_id}.srt"
