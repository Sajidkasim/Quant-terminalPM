"""Refresh a local vintage-aware cache of the effective federal funds rate."""

import argparse
import json
import os
from bisect import bisect_left
from datetime import date, timedelta
from getpass import getpass
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Iterable, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen

from pydantic import Field

from .backtests import BacktestModel

CACHE_PATH = Path(__file__).resolve().parents[1] / "data" / "macro" / "alfred-dff.json"
API_URL = "https://api.stlouisfed.org/fred/series/observations"
PAGE_SIZE = 10_000
MAX_ROWS = 100_000


class RateVintage(BacktestModel):
    observationDate: date
    availableFrom: date
    availableThrough: date
    percent: float


class RateCache(BacktestModel):
    through: date
    observations: list[RateVintage] = Field(max_length=MAX_ROWS)


class SessionRate(BacktestModel):
    date: str
    observationDate: date
    availableFrom: date
    percent: float


def match_rates(days: Iterable[str], cache: RateCache) -> list[SessionRate]:
    """Use the latest observation whose vintage was valid before the session."""
    vintages: dict[date, list[RateVintage]] = {}
    for row in cache.observations:
        vintages.setdefault(row.observationDate, []).append(row)
    observed = sorted(vintages)
    matches = []
    for day in sorted(set(days)):
        session = date.fromisoformat(day)
        known_on = session - timedelta(days=1)
        if known_on > cache.through:
            continue
        start = bisect_left(observed, session - timedelta(days=14))
        end = bisect_left(observed, session)
        for observed_on in reversed(observed[start:end]):
            available = [row for row in vintages[observed_on] if row.availableFrom <= known_on <= row.availableThrough]
            if available:
                row = max(available, key=lambda candidate: candidate.availableFrom)
                matches.append(SessionRate(date=day, observationDate=observed_on,
                                           availableFrom=row.availableFrom, percent=row.percent))
                break
    return matches


def fetch_cache(api_key: str, start: date, through: date) -> RateCache:
    rows = []
    for offset in range(0, MAX_ROWS, PAGE_SIZE):
        query = urlencode({
            "series_id": "DFF", "api_key": api_key, "file_type": "json",
            "observation_start": start.isoformat(), "observation_end": through.isoformat(),
            "realtime_start": start.isoformat(), "realtime_end": through.isoformat(),
            "output_type": 1, "limit": PAGE_SIZE, "offset": offset,
        })
        try:
            with urlopen(f"{API_URL}?{query}", timeout=30) as response:
                result = json.load(response)
        except HTTPError as exc:
            raise ValueError(f"ALFRED returned HTTP {exc.code}. Check the API key and try again.") from None
        except (OSError, URLError, ValueError):
            raise ValueError("Could not read the ALFRED response. Check your connection and try again.") from None
        page = result["observations"]
        if offset + len(page) < min(result["count"], offset + PAGE_SIZE):
            raise ValueError("ALFRED returned an incomplete page. The current cache was kept.")
        for item in page:
            if item["value"] == ".":
                continue
            rows.append(RateVintage(
                observationDate=date.fromisoformat(item["date"]),
                availableFrom=date.fromisoformat(item["realtime_start"]),
                availableThrough=date.fromisoformat(item["realtime_end"]),
                percent=float(item["value"]),
            ))
        if offset + len(page) >= result["count"]:
            if not rows:
                raise ValueError("ALFRED returned no effective-rate observations for that range.")
            return RateCache(through=through, observations=rows)
    raise ValueError("ALFRED returned too many vintages. Try a later start date.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=date.fromisoformat, default=date(2000, 1, 1))
    args = parser.parse_args()
    through = date.today()
    if args.start >= through:
        parser.error("Set --start to a date before today.")
    key = (os.environ.get("QT_FRED_API_KEY") or getpass("FRED API key: ")).strip()
    if not key:
        parser.error("A FRED API key is required.")
    try:
        cache = fetch_cache(key, args.start, through)
    except (KeyError, TypeError):
        parser.exit(1, "ALFRED returned unexpected fields. The current cache was kept.\n")
    except ValueError as exc:
        parser.exit(1, f"{exc}\n")
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temp_path: Optional[Path] = None
    try:
        with NamedTemporaryFile(mode="w", dir=CACHE_PATH.parent, delete=False) as handle:
            temp_path = Path(handle.name)
            handle.write(cache.model_dump_json())
        temp_path.replace(CACHE_PATH)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
    print(f"Cached {len(cache.observations):,} DFF vintages through {cache.through}. Refresh Diagnostics.")


if __name__ == "__main__":
    main()
