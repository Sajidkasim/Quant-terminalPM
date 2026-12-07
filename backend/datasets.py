import os
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import Optional

from databento_dbn import Metadata
from zstandard import ZstdDecompressor, ZstdError

MAX_ENTRIES = 25_000
MAX_SCAN_SECONDS = 15
MAX_HEADER_BYTES = 8 * 1024 * 1024
FORMATS = (".dbn.zst", ".dbn", ".parquet", ".csv")


class DatasetPathError(ValueError):
    pass


@dataclass
class Scan:
    path: Path
    status: str = "empty"
    detail: str = ""
    files: int = 0
    size: int = 0
    formats: set[str] = field(default_factory=set)
    samples: list[str] = field(default_factory=list)
    dataset: Optional[str] = None
    symbols: set[str] = field(default_factory=set)


def _suffix(path: Path) -> Optional[str]:
    return next((ext for ext in FORMATS if path.name.lower().endswith(ext)), None)


def _read_dbn(stream) -> Metadata:
    prefix = stream.read(8)
    size = int.from_bytes(prefix[4:], "little")
    if len(prefix) != 8 or prefix[:3] != b"DBN" or not 0 < size <= MAX_HEADER_BYTES:
        raise ValueError("Invalid DBN header or header exceeds the size limit")
    body = stream.read(size)
    if len(body) != size:
        raise ValueError("Truncated DBN header")
    return Metadata.decode(prefix + body)


def _metadata(path: Path, suffix: str) -> Metadata:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError("Expected a regular file")
        if suffix == ".dbn.zst":
            with ZstdDecompressor(max_window_size=64 * 1024 * 1024).stream_reader(file) as stream:
                return _read_dbn(stream)
        return _read_dbn(file)


def scan_data_path(raw_path: str, roots: tuple[Path, ...], provider: str,
                   schema: str, symbols: list[str]) -> Scan:
    raw_path = raw_path.strip()
    if not raw_path or "\x00" in raw_path:
        raise DatasetPathError("Enter a local dataset path.")
    if os.name != "nt" and PureWindowsPath(raw_path).drive:
        raise DatasetPathError("Use a path on the server. Windows drive and UNC paths require a Windows server.")
    try:
        expanded = Path(raw_path).expanduser()
        if not expanded.is_absolute():
            raise DatasetPathError("Use an absolute dataset path or a path starting with ~/.")
        path = expanded.resolve()
    except (OSError, RuntimeError) as exc:
        raise DatasetPathError("The path could not be resolved.") from exc
    if not any(path.is_relative_to(root) for root in roots):
        raise DatasetPathError("The path must be inside an allowed local data root (QT_DATA_ROOTS).")

    result = Scan(path)
    allowed = {
        "databento": FORMATS,
        "local_parquet": (".parquet",),
        "local_csv": (".csv",),
    }[provider]
    try:
        mode = path.stat().st_mode
    except FileNotFoundError:
        result.status, result.detail = "path_missing", "The path does not exist."
        return result
    except OSError:
        result.status, result.detail = "scan_incomplete", "The path could not be accessed."
        return result

    pending = [path] if stat.S_ISDIR(mode) else []
    deadline = time.monotonic() + MAX_SCAN_SECONDS
    entries = issues = invalid = headers = 0
    first_error = ""

    def inspect(file: Path, mode: int) -> None:
        nonlocal headers, invalid, first_error
        suffix = _suffix(file)
        if not stat.S_ISREG(mode) or suffix not in allowed:
            return
        if file.resolve() != file:
            raise OSError("File moved or became a symlink")
        result.files += 1
        result.size += file.stat().st_size
        result.formats.add(suffix)
        label = file.relative_to(path).as_posix() if file != path else file.name
        result.samples[:] = sorted([*result.samples, label])[:6]
        if suffix not in (".dbn", ".dbn.zst"):
            return
        try:
            metadata = _metadata(file, suffix)
            if str(metadata.schema) != schema:
                raise ValueError(f"expected {schema}, found {metadata.schema}")
            if result.dataset and result.dataset != metadata.dataset:
                raise ValueError("mixed Databento datasets")
            result.dataset = metadata.dataset
            result.symbols.update(metadata.symbols)
            headers += 1
        except (ValueError, ZstdError) as exc:
            invalid += 1
            if not first_error:
                first_error = f"{label}: {exc}"

    try:
        if not pending:
            inspect(path, mode)
        while pending and entries < MAX_ENTRIES and time.monotonic() < deadline:
            folder = pending.pop()
            try:
                if folder.resolve() != folder:
                    raise OSError("Directory moved or became a symlink")
                with os.scandir(folder) as children:
                    for child in children:
                        if entries >= MAX_ENTRIES or time.monotonic() >= deadline:
                            issues += 1
                            break
                        entries += 1
                        try:
                            if child.is_symlink():
                                issues += 1
                                continue
                            child_path = Path(child.path)
                            child_mode = child.stat(follow_symlinks=False).st_mode
                            if stat.S_ISDIR(child_mode):
                                pending.append(child_path)
                            else:
                                inspect(child_path, child_mode)
                        except (OSError, RuntimeError):
                            issues += 1
            except (OSError, RuntimeError):
                issues += 1
    except OSError:
        issues += 1

    declared = {symbol.removesuffix(".FUT") for symbol in symbols}
    found = {symbol.removesuffix(".FUT") for symbol in result.symbols}
    if issues or pending:
        result.status, result.detail = "scan_incomplete", "Skipped inaccessible paths or symlinks, or reached the scan budget."
    elif invalid:
        result.status, result.detail = "invalid", f"{invalid} DBN header(s) failed validation. {first_error}"
    elif not result.files:
        result.status, result.detail = "empty", "No supported regular files found for this provider."
    elif headers == result.files and declared - found:
        result.status, result.detail = "invalid", f"DBN query symbols do not include: {', '.join(sorted(declared - found))}."
    elif headers == result.files:
        result.status = "header_verified"
        result.detail = f"{headers:,} DBN header(s) verified for {result.dataset} / {schema}. Record coverage still needs validation."
    else:
        result.status, result.detail = "discovered", "Files discovered. CSV and Parquet records still need format and coverage checks."
    return result
