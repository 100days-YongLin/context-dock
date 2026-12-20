"""Summarize click-to-current-body timings, excluding each warm-up."""
from pathlib import Path
from statistics import median
import re
import sys

root = Path(sys.argv[1])
print("delay stage n visible_ms current_ms min_ms max_ms dispatch_ms transport_ms render_ms snapshots,reads sources")
for delay in (0, 180, 900, 5000):
    files = sorted(root.glob(f"body-{delay}-*.log"))
    if delay == 5000 and not files:
        continue
    for stage in ("first", "again"):
        rows, visible, sources = [], [], []
        for path in files:
            if path.stem.endswith("-0"):
                continue
            match = re.search(rf"\b{stage}=([0-9,]+)", path.read_text())
            if not match:
                raise ValueError(path)
            row = tuple(map(int, match[1].split(",")))
            if len(row) != 6 or row[0] != sum(row[1:4]) or row[2] < delay:
                raise ValueError(path)
            visible.append(int(re.search(rf"\b{stage}Visible=(\d+)", path.read_text())[1]))
            sources.append(re.search(rf"\b{stage}Source=(\w+)", path.read_text())[1])
            rows.append(row)
        total, dispatch, transport, render, snapshots, reads = zip(*rows)
        counts = sorted(set(zip(snapshots, reads)))
        print(delay, stage, len(rows), median(visible), median(total), min(total), max(total),
              median(dispatch), median(transport), median(render), counts, {s: sources.count(s) for s in sorted(set(sources))})
