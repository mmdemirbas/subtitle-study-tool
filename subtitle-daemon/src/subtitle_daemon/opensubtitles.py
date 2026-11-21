"""OpenSubtitles REST API client.

Docs: https://opensubtitles.stoplight.io — the reference pages are rendered
client-side, so the response shapes below were confirmed against live calls
rather than read off the spec. Everything is therefore read defensively: a
missing or renamed field degrades one result, it does not fail the request.

Quota, from https://opensubtitles.tawk.help/article/getting-started:
searching is unlimited, downloading is not - 5 per day anonymous, 10 per day
for a free account, more for VIP. `Cache` is what keeps this tool inside that.
"""

from __future__ import annotations

import gzip
import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any

from .config import API_BASE, USER_AGENT

logger = logging.getLogger(__name__)

# How long one call may wait. It was 20, and that is per attempt at a
# connection rather than per call, so a host with two addresses that answers on
# neither held a call for 40.
#
# Measured from the running log, 2026-11-10 to 11-21, 127 searches: the calls
# that answered took 0.1 to 5.2 seconds but for one at 11.2, and the ones that
# never answered took 40 each. Ten keeps every answer but that one and halves
# the wait for the ones that were never coming.
TIMEOUT_SECONDS = 10


class OpenSubtitlesError(RuntimeError):
    """An API call failed in a way the caller should surface to the user."""

    def __init__(
        self, message: str, *, status: int | None = None, unreachable: bool = False
    ) -> None:
        super().__init__(message)
        self.status = status
        # No answer at all, as opposed to an answer that is an error. The
        # difference decides whether asking the same host again is worth it;
        # see _pick_feature in server.py.
        self.unreachable = unreachable


class QuotaExceededError(OpenSubtitlesError):
    """The daily download allowance is used up.

    Separated from the generic error because the remedy is different: waiting
    or signing in, not retrying.
    """


@dataclass(frozen=True)
class Feature:
    """A title in OpenSubtitles' index, from /features.

    Worth a separate call because it answers a question `/subtitles?query=`
    cannot: does this film exist here at all? A fuzzy subtitle search always
    returns *something*, so absence is indistinguishable from a bad match.
    /features says plainly when a title is unknown, and when it is known it
    hands back an IMDb id, which turns the subtitle search from fuzzy to exact.
    """

    imdb_id: str
    title: str
    year: int | None
    feature_type: str  # "Movie" | "Tvshow" | "Episode"
    subtitles_count: int
    # How many subtitles exist in each language, which for a series is the only
    # count that means anything.
    #
    # `subtitles_count` on a Tvshow counts what is filed against the show entry
    # itself, not against its episodes, so a show whose subtitles all hang off
    # episodes reports zero next to a per-language breakdown that does not.
    # Measured against the live index: "Not Suitable for Work" (2026) reports
    # 0 with 61 across 13 languages beside it, "Where the Bears Are" reports 0
    # with 701, "Mercy Street" 0 with 187, "Severance" (2022) 8 with 1258.
    subtitles_by_language: dict[str, int] = field(default_factory=dict)

    @property
    def is_series(self) -> bool:
        return self.feature_type.lower() in ("tvshow", "episode")

    @property
    def total_subtitles(self) -> int:
        """What this entry stands for, counted the same way for every kind.

        Both numbers are read because neither is reliable alone: a Tvshow
        under-reports the scalar, and "The Care Bears" reports 11 against a
        per-language map holding 1. Taking the larger keeps a ranking that used
        the scalar from ever seeing a smaller number than it did before.
        """
        return max(self.subtitles_count, sum(self.subtitles_by_language.values()))

    @property
    def languages(self) -> list[str]:
        """The languages this entry actually has a subtitle in.

        Free - it arrives with the title lookup - and it is the difference
        between "we could not find a Turkish subtitle" and "there is no Turkish
        subtitle to find", which are different problems with different remedies.
        """
        return sorted(code for code, count in self.subtitles_by_language.items() if count > 0)


@dataclass(frozen=True)
class SearchResult:
    """One candidate subtitle, flattened from the API's nested shape."""

    file_id: int
    subtitle_id: str
    language: str
    release: str
    movie_name: str
    year: int | None
    season: int | None
    episode: int | None
    download_count: int
    from_trusted: bool
    hearing_impaired: bool
    # What is IN the file, as far as a search result can say before it is
    # downloaded. foreign_parts_only is the one that changes the answer most:
    # it means the upload deliberately carries only the lines spoken in another
    # language, so a reader choosing on download count alone picks a file with
    # a tenth of the dialogue in it and cannot see why.
    foreign_parts_only: bool
    machine_translated: bool
    ai_translated: bool
    # The uploaders' own verdict. Votes travel with it because a 10 from one
    # person and a 9 from four hundred are not the same claim.
    ratings: float | None
    votes: int
    fps: float | None
    url: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "file_id": self.file_id,
            "subtitle_id": self.subtitle_id,
            "language": self.language,
            "release": self.release,
            "movie_name": self.movie_name,
            "year": self.year,
            "season": self.season,
            "episode": self.episode,
            "download_count": self.download_count,
            "from_trusted": self.from_trusted,
            "hearing_impaired": self.hearing_impaired,
            "foreign_parts_only": self.foreign_parts_only,
            "machine_translated": self.machine_translated,
            "ai_translated": self.ai_translated,
            "ratings": self.ratings,
            "votes": self.votes,
            "fps": self.fps,
            "url": self.url,
        }


@dataclass
class DownloadResult:
    """A downloaded subtitle plus what the API said about remaining quota."""

    content: bytes
    file_name: str
    remaining: int | None = None
    reset_time: str | None = None
    quota_headers: dict[str, str] = field(default_factory=dict)


class Client:
    """Thin OpenSubtitles client. One instance per daemon process."""

    def __init__(self, api_key: str) -> None:
        self._api_key = api_key
        self._token: str | None = None
        # Per thread: the daemon answers each request on a thread of its own
        # and this one client serves them all.
        self._timed = threading.local()

    def record_calls(self) -> list[tuple[str, int]]:
        """Collect this thread's API calls from now on, as (path, milliseconds).

        A search is two to four calls in a row, and when one takes ten seconds
        the reader sees only a long "Looking for subtitles…". The list is what
        the daemon hands back with the search and logs when it was slow, so a
        slow answer says which call it waited on.
        """
        calls: list[tuple[str, int]] = []
        self._timed.calls = calls
        return calls

    # --- auth ---------------------------------------------------------------

    def login(self, username: str, password: str) -> None:
        """Authenticate to raise the download quota above the anonymous 5/day.

        A failure here is not fatal - the daemon carries on unauthenticated at
        the lower limit - so this logs and returns rather than raising.
        """
        try:
            payload = self._request(
                "POST",
                "/login",
                body={"username": username, "password": password},
            )
        except OpenSubtitlesError as err:
            logger.warning("OpenSubtitles login failed, continuing anonymously: %s", err)
            return

        token = payload.get("token")
        if isinstance(token, str) and token:
            self._token = token
            logger.info("Signed in to OpenSubtitles as %s", username)
        else:
            logger.warning("OpenSubtitles login returned no token; continuing anonymously")

    @property
    def authenticated(self) -> bool:
        return self._token is not None

    # --- search -------------------------------------------------------------

    def features(self, query: str) -> list[Feature]:
        """Look a title up in the index. Free, and says when nothing exists."""
        if not query:
            return []
        payload = self._request("GET", "/features", params={"query": query})
        raw = payload.get("data")
        if not isinstance(raw, list):
            return []
        return [parsed for item in raw if (parsed := _parse_feature(item))]

    def search(
        self,
        *,
        query: str = "",
        languages: tuple[str, ...],
        year: int | None = None,
        season: int | None = None,
        episode: int | None = None,
        imdb_id: str | None = None,
        parent_imdb_id: str | None = None,
        media_type: str | None = None,
        moviehash: str | None = None,
    ) -> list[SearchResult]:
        """Search for subtitles. Unlimited, so callers may retry freely."""
        params: dict[str, str] = {}

        # The API wants languages comma-separated and, per its own best-practice
        # note, parameters in alphabetical order.
        if languages:
            params["languages"] = ",".join(sorted(languages))
        if query:
            params["query"] = query
        if year:
            params["year"] = str(year)
        if season is not None:
            params["season_number"] = str(season)
        if episode is not None:
            params["episode_number"] = str(episode)
        if imdb_id:
            params["imdb_id"] = imdb_id.removeprefix("tt")
        if parent_imdb_id:
            params["parent_imdb_id"] = parent_imdb_id.removeprefix("tt")
        if media_type:
            params["type"] = media_type
        if moviehash:
            params["moviehash"] = moviehash

        payload = self._request("GET", "/subtitles", params=params)
        raw = payload.get("data")
        if not isinstance(raw, list):
            return []

        results = [parsed for item in raw if (parsed := _parse_search_item(item))]
        results.sort(key=_ranking_key, reverse=True)
        return results

    # --- download -----------------------------------------------------------

    def download(self, file_id: int) -> DownloadResult:
        """Resolve a file_id to subtitle bytes. Costs one unit of daily quota."""
        payload = self._request("POST", "/download", body={"file_id": file_id})

        link = payload.get("link")
        if not isinstance(link, str) or not link:
            message = str(payload.get("message") or "download response contained no link")
            raise OpenSubtitlesError(message)

        content = self._fetch_file(link)
        remaining = payload.get("remaining")
        return DownloadResult(
            content=content,
            file_name=str(payload.get("file_name") or f"{file_id}.srt"),
            remaining=int(remaining) if isinstance(remaining, (int, float)) else None,
            reset_time=str(payload.get("reset_time")) if payload.get("reset_time") else None,
        )

    # --- transport ----------------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{API_BASE}{path}"
        if params:
            # Alphabetical order and + for spaces, both per the API's own
            # best-practice guidance.
            ordered = sorted(params.items())
            url = f"{url}?{urllib.parse.urlencode(ordered, quote_via=urllib.parse.quote_plus)}"

        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Api-Key", self._api_key)
        request.add_header("User-Agent", USER_AGENT)
        request.add_header("Accept", "application/json")
        if data is not None:
            request.add_header("Content-Type", "application/json")
        if self._token:
            request.add_header("Authorization", f"Bearer {self._token}")

        started = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                return _read_json(response.read())
        except urllib.error.HTTPError as err:
            raise _translate_http_error(err) from err
        except urllib.error.URLError as err:
            raise OpenSubtitlesError(
                f"could not reach OpenSubtitles: {err.reason}", unreachable=True
            ) from err
        except TimeoutError as err:
            # A timeout while READING is not a URLError - urlopen only wraps
            # what goes wrong on the way in - so it used to leave here as a
            # bare exception and reach the reader as a 500.
            raise OpenSubtitlesError(
                "could not reach OpenSubtitles: timed out", unreachable=True
            ) from err
        finally:
            calls = getattr(self._timed, "calls", None)
            if calls is not None:
                calls.append((path, round((time.monotonic() - started) * 1000)))

    def _fetch_file(self, link: str) -> bytes:
        """Fetch the actual subtitle file from the one-shot download link."""
        request = urllib.request.Request(link)
        request.add_header("User-Agent", USER_AGENT)
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                raw = response.read()
                if response.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except urllib.error.HTTPError as err:
            raise _translate_http_error(err) from err
        except urllib.error.URLError as err:
            raise OpenSubtitlesError(f"could not download subtitle: {err.reason}") from err


def _read_json(raw: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise OpenSubtitlesError("OpenSubtitles returned a non-JSON response") from err
    return parsed if isinstance(parsed, dict) else {"data": parsed}


def _translate_http_error(err: urllib.error.HTTPError) -> OpenSubtitlesError:
    """Turn an HTTP failure into something with a useful message."""
    detail = ""
    try:
        body = err.read().decode("utf-8", errors="replace")
        parsed = json.loads(body)
        if isinstance(parsed, dict):
            detail = str(parsed.get("message") or parsed.get("error") or "")
    except (ValueError, OSError):
        pass

    if err.code == 406 or "quota" in detail.lower() or "limit" in detail.lower():
        return QuotaExceededError(
            detail or "daily download limit reached", status=err.code
        )
    if err.code == 401:
        return OpenSubtitlesError(
            detail or "OpenSubtitles rejected the API key", status=err.code
        )
    if err.code == 429:
        return OpenSubtitlesError(detail or "rate limited, slow down", status=err.code)
    return OpenSubtitlesError(detail or f"OpenSubtitles returned HTTP {err.code}", status=err.code)


def _parse_feature(item: Any) -> Feature | None:
    """Flatten one /features entry, tolerating missing or renamed fields."""
    if not isinstance(item, dict):
        return None
    attributes = item.get("attributes")
    if not isinstance(attributes, dict):
        return None

    imdb_id = attributes.get("imdb_id")
    if imdb_id is None:
        return None

    raw_counts = attributes.get("subtitles_counts")
    by_language: dict[str, int] = {}
    if isinstance(raw_counts, dict):
        for code, count in raw_counts.items():
            number = _as_int(count)
            if number:
                by_language[str(code)] = number

    return Feature(
        imdb_id=str(imdb_id),
        title=str(attributes.get("title") or ""),
        year=_as_int(attributes.get("year")),
        feature_type=str(attributes.get("feature_type") or ""),
        subtitles_count=_as_int(attributes.get("subtitles_count")) or 0,
        subtitles_by_language=by_language,
    )


def _parse_search_item(item: Any) -> SearchResult | None:
    """Flatten one `data[]` entry, tolerating missing or renamed fields."""
    if not isinstance(item, dict):
        return None
    attributes = item.get("attributes")
    if not isinstance(attributes, dict):
        return None

    files = attributes.get("files")
    if not isinstance(files, list) or not files:
        return None
    first = files[0]
    if not isinstance(first, dict):
        return None
    file_id = first.get("file_id")
    if not isinstance(file_id, int):
        return None

    feature = attributes.get("feature_details")
    feature = feature if isinstance(feature, dict) else {}

    movie_name, name_year = _split_year_prefix(
        str(feature.get("movie_name") or feature.get("title") or "")
    )

    return SearchResult(
        file_id=file_id,
        subtitle_id=str(item.get("id") or ""),
        language=str(attributes.get("language") or "").lower(),
        release=str(attributes.get("release") or first.get("file_name") or ""),
        movie_name=movie_name,
        year=_as_int(feature.get("year")) or name_year,
        season=_as_int(feature.get("season_number")),
        episode=_as_int(feature.get("episode_number")),
        download_count=_as_int(attributes.get("download_count")) or 0,
        from_trusted=bool(attributes.get("from_trusted")),
        hearing_impaired=bool(attributes.get("hearing_impaired")),
        foreign_parts_only=bool(attributes.get("foreign_parts_only")),
        machine_translated=bool(attributes.get("machine_translated")),
        ai_translated=bool(attributes.get("ai_translated")),
        ratings=_as_float(attributes.get("ratings")) or None,
        votes=_as_int(attributes.get("votes")) or 0,
        fps=_as_float(attributes.get("fps")),
        url=str(attributes.get("url") or ""),
    )


# OpenSubtitles returns movie_name for films as "2015 - Sicario". Left in place
# it costs every exact title a chunk of its match score, because the year is
# compared against the title the user asked for.
_YEAR_PREFIX = re.compile(r"^\s*(?P<year>19[0-9]{2}|20[0-4][0-9])\s*[-–—]\s*(?=\S)")


def _split_year_prefix(name: str) -> tuple[str, int | None]:
    """Separate a leading "YYYY - " from a title, if present."""
    match = _YEAR_PREFIX.match(name)
    if not match:
        return name.strip(), None
    return name[match.end() :].strip(), int(match.group("year"))


def _ranking_key(result: SearchResult) -> tuple[int, int, int]:
    """Order candidates so the first one is usually the right one.

    Trusted uploads first, then popularity. Hearing-impaired versions sink
    slightly: they are correct subtitles but carry sound annotations that are
    noise when the goal is following dialogue.
    """
    return (
        1 if result.from_trusted else 0,
        -1 if result.hearing_impaired else 0,
        result.download_count,
    )


def _as_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str) and value.strip().lstrip("-").isdigit():
        return int(value)
    return None


def _as_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None
