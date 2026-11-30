from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from chats.app.api.dependencies import (
    close_db,
    close_http_client,
    get_chats_config,
    get_session_factory,
)
from chats.app.api.internal import router as internal_router
from chats.app.api.router import router as chats_router
from chats.app.config import ChatsConfig


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    yield
    await close_db()
    await close_http_client()


app = FastAPI(title="chats", lifespan=lifespan)
setup_observability(app, service="chats")
register_error_handlers(app)


@app.get("/health")
async def health(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    session_factory: Annotated[
        async_sessionmaker[AsyncSession] | None,
        Depends(get_session_factory),
    ],
) -> dict[str, str]:
    if not config.use_in_memory_repos and session_factory is not None:
        try:
            async with session_factory() as session:
                await session.execute(text("SELECT 1"))
        except (SQLAlchemyError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
    return {"status": "ok"}


app.include_router(chats_router)
app.include_router(internal_router)
