import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request

from .models import Desk
from .provider import DemoEventProvider
from .replay import ReplayEngine

REPLAY_INTERVAL_SECONDS = 2
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.engine = ReplayEngine(DemoEventProvider())
    app.state.replay_task = None
    try:
        yield
    finally:
        task = app.state.replay_task
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


app = FastAPI(title="Primus Bot Desk", version="0.2.0", lifespan=lifespan)


async def stream_replay(engine: ReplayEngine) -> None:
    try:
        while engine.desk.replay.status == "PLAYING":
            await asyncio.sleep(REPLAY_INTERVAL_SECONDS)
            engine.step()
    except Exception:
        logger.exception("Paper replay failed")
        engine.fail()


@app.get("/api/state", response_model=Desk)
async def read_state(request: Request) -> Desk:
    return request.app.state.engine.snapshot()


@app.post("/api/bot/start", response_model=Desk)
async def start(request: Request) -> Desk:
    engine = request.app.state.engine
    engine.start()
    return engine.snapshot()


@app.post("/api/bot/pause", response_model=Desk)
async def pause(request: Request) -> Desk:
    engine = request.app.state.engine
    engine.pause()
    return engine.snapshot()


@app.post("/api/account/flatten", response_model=Desk)
async def flatten(request: Request) -> Desk:
    engine = request.app.state.engine
    engine.flatten()
    return engine.snapshot()


@app.post("/api/demo/replay", response_model=Desk)
async def replay(request: Request) -> Desk:
    state = request.app.state
    if state.replay_task is not None:
        state.replay_task.cancel()
    engine = state.engine
    try:
        engine.begin()
    except Exception:
        logger.exception("Could not open the paper replay provider")
        engine.fail()
    state.replay_task = asyncio.create_task(stream_replay(engine))
    return engine.snapshot()
