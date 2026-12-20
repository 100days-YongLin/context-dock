"""One median per milestone, plus the end-to-end median from actual runs."""
from pathlib import Path
import re
from statistics import median
import sys

root = Path(sys.argv[1])
fields = "delay devices select workspace navigate preview input fresh ready total".split()
print("mode n", *fields, "before requests")
for mode in ("journeySingle", "journeyMulti", "journeyMultiRestart"):
    rows = []
    for path in sorted(root.glob(mode + "-*.log")):
        if path.stem.endswith("-0"):
            continue
        row = dict(re.findall(r"(\w+)=([0-9,]+)", path.read_text()))
        if int(row["total"]) != sum(int(row[k]) for k in ("workspace", "navigate", "ready")):
            raise ValueError(path)
        rows.append(row)
    print(mode, len(rows), *(median(int(r[k]) for r in rows) for k in fields),
          *(sorted({r[k] for r in rows}) for k in ("before","requests")))
