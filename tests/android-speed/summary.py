"""Compare speed35 runs. Exclude sample zero (warm-up)."""
import re
import sys
from collections import Counter
from pathlib import Path
from statistics import median


def results(folder):
    samples = {}
    for phase in ('seed', 'cold', 'restart', 'isolate', 'stale'):
        logs = sorted(folder.glob(f'{phase}-*.log'))
        if not logs:
            raise ValueError(f'missing {phase} in {folder}')
        for path in logs:
            text = path.read_text()
            if 'result=passed' not in text or 'INSTRUMENTATION_CODE: -1' not in text:
                raise ValueError(f'failed: {path}')
            if path.stem.endswith('-0'):
                continue
            for stage, ms, dev, snap, chat in re.findall(r'(\w+)=(\d+),(\d+),(\d+),(\d+)', text):
                samples.setdefault(stage, []).append((int(ms), f'{dev}/{snap}/{chat}'))
            if phase == 'stale':
                print(folder.name, text.split('result=passed')[1].splitlines()[0].strip())
    return samples


def show(rows):
    times = [r[0] for r in rows]
    calls = Counter(r[1] for r in rows)
    return f'{median(times):g} [{min(times)}..{max(times)}] ' + ','.join(
        f'{key}x{count}' for key, count in calls.items())


folders = [Path(arg) for arg in sys.argv[1:]]
groups = [results(folder) for folder in folders]
print('ms [min..max] devices/snapshots/chats x n')
print('stage', *(folder.name for folder in folders), sep=' | ')
for name in ('cold', 'restart', 'warm', 'open', 'chatResume', 'reopen', 'switch', 'openB'):
    if len({len(group[name]) for group in groups}) != 1:
        raise ValueError(f'unpaired sample count: {name}')
    print(name, *(show(group[name]) for group in groups), sep=' | ')
