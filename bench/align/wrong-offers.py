"""Where the aligner's wrong offers come from.

    cd subtitle-daemon
    uv run pytest tests/test_align.py          # keeps every pair's answer
    uv run python ../bench/align/wrong-offers.py [--before 2026-10-14]

Reads the answers that run keeps under .pytest_cache and aligns nothing
itself. Prints counts, file ids and programme labels; no subtitle text.

The ceiling in test_align.py (WRONG_OFFER_RATE_CEILING) is a rate over pairs of
files, and it has gone red twice with the aligner standing still, because the
corpus is the download cache and the cache grows. Three questions decide
whether a red run is the aligner or the corpus, and this prints the answer to
each:

- Is every offered pair really two different programmes? The labels are
  printed for the largest groups, to be read.
- Does the aligner give the old rate on the old files? `--before` splits the
  pairs by the date of their files.
- How many independent events is the count? Several files of one film agree
  with another film together, so the events are pairs of programmes, and the
  interval is computed on those.
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import sys
from collections import Counter
from itertools import combinations
from pathlib import Path

DAEMON = Path(__file__).resolve().parents[2] / "subtitle-daemon"
sys.path.insert(0, str(DAEMON / "tests"))

import test_align as gate  # pyright: ignore[reportMissingImports] - found through the sys.path line above


def kept_answers() -> dict[str, dict]:
    stores = sorted((DAEMON / ".pytest_cache" / "d" / "align-verdicts").glob("*.json"))
    if not stores:
        sys.exit("no kept answers: run `uv run pytest tests/test_align.py` in subtitle-daemon first")
    return json.loads(stores[-1].read_text("utf-8"))["answers"]


def dated(stem: str) -> float | None:
    """When the file came into the cache, by the older of its two dates."""
    for base in (gate.CACHE, gate.VIEWER):
        for suffix in (".srt", ".json"):
            path = base / f"{stem}{suffix}"
            if path.exists():
                stat = path.stat()
                return min(stat.st_mtime, getattr(stat, "st_birthtime", stat.st_mtime))
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Where the aligner's wrong offers come from.")
    parser.add_argument("--before", default="2026-10-14", help="split the pairs by files dated before this day")
    before = parser.parse_args().before
    cut = datetime.datetime.fromisoformat(before).timestamp()

    _, films = gate._corpus()
    answers = kept_answers()
    different = [
        (x, y)
        for x, y in combinations(sorted(films), 2)
        if gate._relation(x, y, films) == "different" and f"{x}|{y}" in answers
    ]
    offered = [(x, y) for x, y in different if answers[f"{x}|{y}"]["ok"]]
    applied = [pair for pair in offered if answers["|".join(pair)].get("verdict") == "apply"]
    print(f"files {len(films)}, different-film pairs {len(different)}")
    print(f"offered {len(offered)} = {len(offered) / len(different):.5f}; applied {len(applied)}")

    old = {stem for stem in films if (dated(stem) or math.inf) < cut}
    print(f"\nby the date of the files ({len(old)} dated before {before})")
    for name, wanted in (("both before", 2), ("one before", 1), ("neither", 0)):
        of = [pair for pair in different if sum(stem in old for stem in pair) == wanted]
        hit = [pair for pair in offered if sum(stem in old for stem in pair) == wanted]
        print(f"  {name:12s} {len(hit):4d} of {len(of):6d} = {len(hit) / max(1, len(of)):.5f}")

    groups = Counter(frozenset((films[x], films[y])) for x, y in offered)
    sizes = Counter(groups.values())
    spread = math.sqrt(sum(size * size for size in groups.values()))
    print(f"\nby pair of programmes: {len(groups)} pairs; offers per pair {dict(sorted(sizes.items()))}")
    for name, deviation in (("as independent events", math.sqrt(len(offered))), ("a pair of programmes as the event", spread)):
        upper = len(offered) + 1.96 * deviation
        print(f"  95% upper bound, {name}: sd {deviation:.1f}, {upper:.0f} pairs = {upper / len(different):.5f}")

    busiest = Counter(stem for pair in offered for stem in pair).most_common(6)
    print("\nfiles in most offers")
    for stem, count in busiest:
        print(f"  {stem:>16s} {count:3d}  {films[stem]}")
    top = {stem for stem, _ in busiest[:3]}
    rest = [pair for pair in different if not top & set(pair)]
    rest_offered = [pair for pair in offered if not top & set(pair)]
    print(f"  without the first three: {len(rest_offered)} of {len(rest)} = {len(rest_offered) / max(1, len(rest)):.5f}")

    print("\nthe largest groups, to be read: are these two programmes?")
    for pair, size in groups.most_common(8):
        shifts = sorted(
            round(answers[f"{x}|{y}"]["shiftMs"] / 1000, 1)
            for x, y in offered
            if frozenset((films[x], films[y])) == pair and answers[f"{x}|{y}"].get("shiftMs") is not None
        )
        print(f"  {size} offers  {' / '.join(sorted(str(label) for label in pair))}  shifts {shifts}")


if __name__ == "__main__":
    main()
