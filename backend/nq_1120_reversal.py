"""The 11:20 New York reversal uses the same structure and fills with a later reference window."""

from pathlib import Path
from typing import Callable, Optional

from .backtests import BacktestCreate, HistoricalRunRequest, LATE_MORNING_REVERSAL, OpeningSettings
from .nq_structure_shift import DEFAULT_NQ_SETTINGS, run_request as run_reversal

DEFAULT_1120_SETTINGS = OpeningSettings.model_validate({
    **DEFAULT_NQ_SETTINGS.model_dump(),
    "entryStart": LATE_MORNING_REVERSAL.bias_end,
    "entryEnd": "11:25",
    "stopReference": "11:15",
    "timedExit": "11:35",
})


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None], *, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    return run_reversal(path, request, batch_id, progress, fallback=fallback)
