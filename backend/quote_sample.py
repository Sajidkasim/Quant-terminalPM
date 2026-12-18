"""Look up an observed top-of-book sample near a modeled fill."""

import csv
import math
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .backtests import BacktestModel


class QuoteSample(BacktestModel):
    observedAt: float
    bid: float
    ask: float


def find_quote(roots: tuple[Path, ...], contract: str, at: int) -> Optional[QuoteSample]:
    if not re.fullmatch(r"(?:MNQ|NQ|ES)[HMUZ]\d{1,2}", contract):
        return None
    now = datetime.fromtimestamp(at, timezone.utc)
    earliest = datetime.fromtimestamp(at - 5, timezone.utc)
    newest = None
    for root in roots:
        root = root.resolve()
        for day in {now.date(), earliest.date()}:
            path = root / "execution-quotes" / f"{contract}-{day.isoformat()}.csv"
            try:
                if path.resolve() != path or not path.is_file() or path.stat().st_size > 5 * 1024 * 1024:
                    continue
                with path.open(encoding="utf-8-sig", newline="") as stream:
                    for row in csv.DictReader(stream):
                        try:
                            ts = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
                            if ts.tzinfo is None or not earliest <= ts <= now:
                                continue
                            bid, ask = float(row["bid"]), float(row["ask"])
                            stamp = ts.timestamp()
                            if math.isfinite(ask) and 0 < bid <= ask and (newest is None or stamp > newest.observedAt):
                                newest = QuoteSample(observedAt=stamp, bid=bid, ask=ask)
                        except (AttributeError, KeyError, TypeError, ValueError):
                            continue
            except (OSError, UnicodeError, csv.Error):
                continue
    return newest
