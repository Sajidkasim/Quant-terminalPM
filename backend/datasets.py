import json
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
    schema: Optional[str] = None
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


def read_dbn_metadata(path: Path, suffix: str) -> Metadata:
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
            metadata = read_dbn_metadata(file, suffix)
            actual = str(metadata.schema)
            expected = result.schema if schema == "auto" else schema
            if metadata.schema is None or (expected and actual != expected):
                raise ValueError(f"expected {expected or 'a single schema'}, found {actual}; choose one download folder")
            result.schema = actual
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
        result.detail = f"{headers:,} DBN header(s) verified for {result.dataset} / {result.schema}. Record coverage still needs validation."
    else:
        result.status, result.detail = "discovered", "Files discovered. CSV and Parquet records still need format and coverage checks."
    return result

def discover_downloads(roots: tuple[Path, ...]) -> list[dict]:
    """List Databento download folders without reading market records."""
    downloads = []
    pending = [(root, 0) for root in reversed(roots)]
    seen = set()
    remaining = 1000
    while pending and remaining > 0 and len(downloads) < 40:
        folder, depth = pending.pop()
        if folder in seen:
            continue
        seen.add(folder)
        try:
            if folder.resolve() != folder:
                continue
            metadata = folder / "metadata.json"
            if metadata.is_file() and not metadata.is_symlink():
                with metadata.open("rb") as stream:
                    raw = stream.read(128 * 1024 + 1)
                if len(raw) <= 128 * 1024:
                    document = json.loads(raw)
                    query = document.get("query") if isinstance(document, dict) else None
                    if isinstance(query, dict):
                        symbols, dataset, schema = (query.get(key) for key in ("symbols", "dataset", "schema"))
                        if (isinstance(symbols, list) and len(symbols) <= 100
                                and all(isinstance(symbol, str) and symbol.strip() for symbol in symbols)
                                and isinstance(dataset, str) and 0 < len(dataset) <= 40
                                and isinstance(schema, str) and 0 < len(schema) <= 40):
                            role = {"ohlcv-1m": "1-minute bars", "ohlcv-1s": "1-second bars",
                                    "definition": "Contract definitions"}.get(schema, schema)
                            label = " / ".join(symbol.removesuffix(".FUT") for symbol in symbols[:4]) or dataset
                            downloads.append({"name": f"{label} · {role}"[:100], "path": str(folder),
                                              "provider": "databento", "schemaType": schema,
                                              "symbols": symbols})
                            continue
            if depth < 4:
                with os.scandir(folder) as children:
                    for child in children:
                        remaining -= 1
                        if child.is_dir(follow_symlinks=False):
                            pending.append((Path(child.path), depth + 1))
                        if not remaining:
                            break
        except (OSError, ValueError, RuntimeError):
            continue
    return sorted(downloads, key=lambda item: (item["schemaType"] != "ohlcv-1m",
                                                item["schemaType"] != "definition", item["name"], item["path"]))
