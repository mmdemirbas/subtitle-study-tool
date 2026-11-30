#!/usr/bin/env python3
"""Check yukleme.html against the prepared store files beside it.

Run from anywhere: python3 docs/store/yukleme_denetle.py
Exit 0 when every check passes, 1 otherwise.

Checks:
- every text box (<pre class="box">) names its source with data-src, and its
  text appears verbatim in that .md file;
- no box carries a placeholder (<PASTE, NEVER COMMIT);
- every character count on the sheet equals the real length of its box, and a
  box with data-limit is within the limit;
- every path behind a "Yolu kopyala" button (data-rel) exists, unless the row
  marks it data-created (a folder a step tells the owner to create);
- every image with data-size has that size, read from its PNG header.
"""
import html.parser
import pathlib
import re
import struct
import sys
import zlib

HERE = pathlib.Path(__file__).resolve().parent
SHEET = HERE / "yukleme.html"
PLACEHOLDERS = ("<PASTE", "NEVER COMMIT")


class Sheet(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.boxes = []      # dicts: src, limit, text, count
        self.files = []      # dicts: rel, size, created
        self._pre = None
        self._group = None   # current .copywrap
        self._div_depth = 0
        self._group_depth = None
        self._count = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = (a.get("class") or "").split()
        if tag == "div":
            self._div_depth += 1
            if "copywrap" in cls:
                self._group = []
                self._group_depth = self._div_depth
        if "data-rel" in a:
            self.files.append({"rel": a["data-rel"], "size": a.get("data-size"),
                               "created": "data-created" in a})
        if tag == "pre" and "box" in cls:
            self._pre = {"src": a.get("data-src"), "limit": a.get("data-limit"),
                         "text": "", "count": None}
            self.boxes.append(self._pre)
            if self._group is not None:
                self._group.append(self._pre)
        if tag == "span" and "count" in cls and self._group is not None:
            self._count = ""

    def handle_endtag(self, tag):
        if tag == "pre":
            self._pre = None
        if tag == "span" and self._count is not None:
            m = re.match(r"\s*(\d+)", self._count)
            if self._group:
                self._group[-1]["count"] = int(m.group(1)) if m else self._count
            self._count = None
        if tag == "div":
            if self._group_depth == self._div_depth:
                self._group = None
                self._group_depth = None
            self._div_depth -= 1

    def handle_data(self, data):
        if self._pre is not None:
            self._pre["text"] += data
        if self._count is not None:
            self._count += data


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", head[16:24])


def icon_border_alpha(path, pad=16):
    """Largest alpha in the outer `pad` pixels of an 8-bit RGBA PNG, or None."""
    data = path.read_bytes()
    w, h = struct.unpack(">II", data[16:24])
    depth, ctype, interlace = data[24], data[25], data[28]
    if depth != 8 or ctype != 6 or interlace != 0:
        return None
    idat, pos = b"", 8
    while pos < len(data):
        n = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        if kind == b"IDAT":
            idat += data[pos + 8:pos + 8 + n]
        pos += 12 + n
    raw, bpp, stride = zlib.decompress(idat), 4, w * 4
    rows, prev, i = [], bytearray(stride), 0
    for _ in range(h):
        ft, line = raw[i], bytearray(raw[i + 1:i + 1 + stride])
        i += 1 + stride
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            if ft == 1:
                line[x] = (line[x] + a) & 255
            elif ft == 2:
                line[x] = (line[x] + b) & 255
            elif ft == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif ft == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(line)
        prev = line
    worst = 0
    for y in range(h):
        for x in range(w):
            if x < pad or y < pad or x >= w - pad or y >= h - pad:
                worst = max(worst, rows[y][x * 4 + 3])
    return worst


def main():
    sheet = Sheet()
    sheet.feed(SHEET.read_text(encoding="utf-8"))
    fails = []
    sources = {}

    for n, box in enumerate(sheet.boxes, 1):
        text, label = box["text"], repr(box["text"][:48])
        if not box["src"]:
            fails.append(f"box {n} {label}: no data-src")
            continue
        src = sources.setdefault(box["src"], (HERE / box["src"]).read_text(encoding="utf-8"))
        if text not in src:
            fails.append(f"box {n} {label}: not verbatim in {box['src']}")
        for p in PLACEHOLDERS:
            if p in text:
                fails.append(f"box {n} {label}: carries placeholder {p}")
        if box["count"] is not None and box["count"] != len(text):
            fails.append(f"box {n} {label}: sheet says {box['count']}, real length {len(text)}")
        if box["limit"] and len(text) > int(box["limit"]):
            fails.append(f"box {n} {label}: {len(text)} over limit {box['limit']}")
    counted = sum(1 for b in sheet.boxes if b["count"] is not None)
    print(f"text boxes: {len(sheet.boxes)} checked, {counted} with a count on the sheet")

    skipped = []
    for f in sheet.files:
        path = (HERE / f["rel"]).resolve()
        if f["created"]:
            skipped.append(f["rel"])
            continue
        if not path.exists():
            fails.append(f"path missing: {f['rel']} -> {path}")
            continue
        if f["size"]:
            want = tuple(int(v) for v in f["size"].split("x"))
            got = png_size(path)
            if got != want:
                fails.append(f"image {f['rel']}: {got} is not {want}")
            else:
                print(f"image ok: {f['rel']} {got[0]}x{got[1]}")
            if path.name.startswith("icon-"):
                alpha = icon_border_alpha(path)
                note = "not RGBA 8-bit, not checked" if alpha is None else (
                    "fully transparent" if alpha == 0 else f"max alpha {alpha}")
                print(f"  info: icon's outer 16 px (Google: 96x96 art + transparent padding): {note}")
    print(f"paths: {len(sheet.files) - len(skipped)} checked"
          + (f", {len(skipped)} created by a step and not checked: {', '.join(skipped)}" if skipped else ""))

    if fails:
        print("\nFAIL")
        for line in fails:
            print(" -", line)
        return 1
    print("\nOK: every box verbatim, no placeholder, counts and limits right, paths and sizes right")
    return 0


if __name__ == "__main__":
    sys.exit(main())
