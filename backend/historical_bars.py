import os
import stat
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Iterator, Optional
from zoneinfo import ZoneInfo

from databento_dbn import DBNDecoder, OHLCVMsg
from zstandard import ZstdDecompressor

NY = ZoneInfo("America/New_York")
PRICE_SCALE = 10**9


@dataclass(frozen=True)
class Bar:
    open: int
    high: int
    low: int
    close: int
    volume: Optional[int] = None


def epoch(day: date, minute: int) -> int:
    return int(datetime(day.year, day.month, day.day, minute // 60, minute % 60, tzinfo=NY).timestamp())


def read_bars(path: Path) -> Iterator[OHLCVMsg]:
    decoder = DBNDecoder()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError("The dataset archive must be a regular file.")
        with ZstdDecompressor(max_window_size=64 * 1024 * 1024).stream_reader(file) as stream:
            while chunk := stream.read(2 * 1024 * 1024):
                decoder.write(chunk)
                for record in decoder.decode():
                    if isinstance(record, OHLCVMsg):
                        yield record
