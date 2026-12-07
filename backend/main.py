from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .db import DeskStore, DomainError
from .datasets import discover_downloads
from .models import (
    AccountCreate,
    AccountUpdate,
    BotAction,
    BotCreate,
    DataSourceCreate,
    DeskState,
    StrategyCreate,
)

UI_DIST = Path(__file__).resolve().parents[1] / "frontend" / "dist"


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.store = DeskStore()
    yield


app = FastAPI(
    title="Quant Terminal PM",
    version="1.0.0",
    description="Multi-account futures desk for prop & personal accounts, strategy orchestration, and Databento datasets.",
    lifespan=lifespan,
)

app.mount("/assets", StaticFiles(directory=UI_DIST / "assets", check_dir=False), name="frontend_assets")


@app.get("/", include_in_schema=False)
def serve_terminal():
    index = UI_DIST / "index.html"
    if not index.is_file():
        return JSONResponse(status_code=503, content={"message": "Build the dashboard with pnpm --dir frontend build."})
    return FileResponse(index, headers={"Cache-Control": "no-cache"})


@app.exception_handler(DomainError)
async def handle_domain_error(_request: Request, exc: DomainError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"code": exc.code, "message": exc.message},
    )


def _store(request: Request) -> DeskStore:
    if not hasattr(request.app.state, "store"):
        request.app.state.store = DeskStore()
    return request.app.state.store


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/desk", response_model=DeskState)
def get_desk(request: Request) -> DeskState:
    return _store(request).get_state()


# --- Accounts ---


@app.post("/api/accounts", response_model=DeskState, status_code=201)
def create_account(request: Request, payload: AccountCreate) -> DeskState:
    store = _store(request)
    store.create_account(payload)
    return store.get_state()


@app.patch("/api/accounts/{account_id}", response_model=DeskState)
def update_account(request: Request, account_id: str, payload: AccountUpdate) -> DeskState:
    store = _store(request)
    store.update_account(account_id, payload)
    return store.get_state()


@app.post("/api/accounts/{account_id}/kill-switch/latch", response_model=DeskState)
def latch_kill_switch(request: Request, account_id: str) -> DeskState:
    store = _store(request)
    store.latch_account_kill_switch(account_id)
    return store.get_state()


@app.post("/api/accounts/{account_id}/kill-switch/reset", response_model=DeskState)
def reset_kill_switch(request: Request, account_id: str) -> DeskState:
    store = _store(request)
    store.reset_account_kill_switch(account_id)
    return store.get_state()


@app.delete("/api/accounts/{account_id}", response_model=DeskState)
def delete_account(
    request: Request,
    account_id: str,
    force: bool = Query(default=False),
) -> DeskState:
    store = _store(request)
    store.delete_account(account_id, force=force)
    return store.get_state()


@app.post("/api/emergency-stop", response_model=DeskState)
def global_emergency_stop(request: Request) -> DeskState:
    store = _store(request)
    store.global_emergency_stop()
    return store.get_state()


# --- Strategies ---


@app.post("/api/strategies", response_model=DeskState, status_code=201)
def create_strategy(request: Request, payload: StrategyCreate) -> DeskState:
    store = _store(request)
    store.create_strategy(payload)
    return store.get_state()


@app.delete("/api/strategies/{strategy_id}", response_model=DeskState)
def delete_strategy(
    request: Request,
    strategy_id: str,
    force: bool = Query(default=False),
) -> DeskState:
    store = _store(request)
    store.delete_strategy(strategy_id, force=force)
    return store.get_state()


# --- Bots ---


@app.post("/api/bots", response_model=DeskState, status_code=201)
def create_bot(request: Request, payload: BotCreate) -> DeskState:
    store = _store(request)
    store.create_bot(payload)
    return store.get_state()


@app.post("/api/bots/{bot_id}/command", response_model=DeskState)
def command_bot(request: Request, bot_id: str, payload: BotAction) -> DeskState:
    store = _store(request)
    store.command_bot(bot_id, payload.action)
    return store.get_state()


@app.delete("/api/bots/{bot_id}", response_model=DeskState)
def delete_bot(request: Request, bot_id: str) -> DeskState:
    store = _store(request)
    store.delete_bot(bot_id)
    return store.get_state()


# --- Data Sources (Databento Local Datasets) ---


@app.get("/api/data-sources/discover")
def discover_data_sources(request: Request):
    roots = _store(request).data_roots
    return {"roots": [str(root) for root in roots], "downloads": discover_downloads(roots)}


@app.post("/api/data-sources", response_model=DeskState, status_code=201)
def create_data_source(request: Request, payload: DataSourceCreate, check: bool = False) -> DeskState:
    store = _store(request)
    store.create_data_source(payload, check=check)
    return store.get_state()


@app.post("/api/data-sources/{source_id}/rescan", response_model=DeskState)
def rescan_data_source(request: Request, source_id: str) -> DeskState:
    store = _store(request)
    store.rescan_data_source(source_id)
    return store.get_state()


@app.delete("/api/data-sources/{source_id}", response_model=DeskState)
def delete_data_source(request: Request, source_id: str) -> DeskState:
    store = _store(request)
    store.delete_data_source(source_id)
    return store.get_state()


# --- Audit ---


@app.delete("/api/events", response_model=DeskState)
def clear_events(request: Request) -> DeskState:
    store = _store(request)
    store.clear_audit_log()
    return store.get_state()
