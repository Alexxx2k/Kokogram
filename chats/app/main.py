import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Annotated

from asyncpg import PostgresError
from fastapi import Depends, FastAPI
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from chats.app.adapters.avatar_storage import S3AvatarStorage
from chats.app.adapters.rabbit_event_publisher import RabbitEventPublisher
from chats.app.api.dependencies import (
    close_app_resources,
    get_rabbit_event_publisher,
    get_s3_avatar_storage,
    get_session_factory,
    init_app_state,
)
from chats.app.api.internal import router as internal_router
from chats.app.api.router import router as chats_router
from chats.app.config import ChatsConfig

_HEALTH_TIMEOUT_SECONDS = 3


@asynccontextmanager
async def lifespan(application: FastAPI) -> AsyncGenerator[None, None]:
    try:
        yield
    finally:
        await close_app_resources(application)


def create_app(config: ChatsConfig | None = None) -> FastAPI:
    application = FastAPI(title="chats", lifespan=lifespan)
    init_app_state(application, config=config)
    setup_observability(application, service="chats")
    register_error_handlers(application)

    @application.get("/health")
    async def health(
        session_factory: Annotated[
            async_sessionmaker[AsyncSession] | None,
            Depends(get_session_factory),
        ],
        rabbit: Annotated[RabbitEventPublisher | None, Depends(get_rabbit_event_publisher)],
        storage: Annotated[S3AvatarStorage | None, Depends(get_s3_avatar_storage)],
    ) -> dict[str, str]:
        try:
            async with asyncio.timeout(_HEALTH_TIMEOUT_SECONDS):
                if session_factory is not None:
                    async with session_factory() as session:
                        await session.execute(text("SELECT 1"))
                if rabbit is not None:
                    await rabbit.check_health()
                if storage is not None:
                    await storage.check_health()
        except (SQLAlchemyError, PostgresError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
        return {"status": "ok"}

    application.include_router(chats_router)
    application.include_router(internal_router)
    return application


app = create_app()
