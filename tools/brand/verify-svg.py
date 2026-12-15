"""Verify the generated SVGs: XML well-formedness, id uniqueness, reference integrity."""

import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(r"D:\11\Projects\Absolute Solver")
targets = [
    ROOT / "assets/brand/absolute-solver.svg",
    ROOT / "assets/brand/absolute-solver-icon.svg",
    ROOT / "assets/brand/absolute-solver-icon-maskable.svg",
    ROOT / "assets/brand/absolute-solver-live.svg",
    *sorted((ROOT / "assets/brand/states").glob("*.svg")),
    ROOT / "tools/face/icon.svg",
    ROOT / "tools/face/icon-maskable.svg",
]

ok = True
for path in targets:
    text = path.read_text(encoding="utf-8")
    try:
        ET.fromstring(text)
        xml = "well-formed"
    except ET.ParseError as exc:
        xml = f"PARSE ERROR {exc}"
        ok = False

    ids = re.findall(r'\sid="([^"]+)"', text)
    dup = {i for i in ids if ids.count(i) > 1}
    refs = set(re.findall(r"url\(#([^)]+)\)", text))
    missing = sorted(r for r in refs if r not in ids)

    flags = []
    if dup:
        flags.append(f"duplicate ids {sorted(dup)[:6]}")
        ok = False
    if missing:
        flags.append(f"missing refs {missing[:6]}")
        ok = False

    size_kb = len(text.encode()) / 1024
    print(
        f"{path.relative_to(ROOT)!s:<52} {size_kb:7.1f} KB  ids={len(ids):3d} refs={len(refs):2d}  "
        f"{xml}{'  ' + '; '.join(flags) if flags else ''}"
    )

print("\nRESULT:", "ok" if ok else "problems found")
sys.exit(0 if ok else 1)
