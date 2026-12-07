import asyncio
import inspect
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager

import httpx
from fastapi import FastAPI, Request
from kokogram_shared import AppError, ErrorCode, UuidGenerator
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from sqlalchemy.exc import SQLAlchemyError

from users.app.adapters.avatar_storage import S3AvatarStorage
from users.app.adapters.database import Database
from users.app.adapters.http_chats_client import HttpChatsClient
from users.app.adapters.in_memory_chats_client import InMemoryChatsClient
from users.app.api.auth import router as auth_router
from users.app.api.avatars import router as avatars_router
from users.app.api.blocks import router as blocks_router
from users.app.api.contacts import router as contacts_router
from users.app.api.dependencies import get_settings
from users.app.api.internal import router as internal_router
from users.app.api.users import router as users_router

_HEALTH_TIMEOUT_SECONDS = 2.5


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings_provider = app.dependency_overrides.get(get_settings, get_settings)
    settings = settings_provider()
    if inspect.isawaitable(settings):
        settings = await settings
    if not settings.url_signing_secret:
        raise ValueError("Задайте URL_SIGNING_SECRET для подписанных ссылок")
    async with AsyncExitStack() as stack:
        database = Database(settings.database_url)
        stack.push_async_callback(database.close)
        app.state.database = database

        storage = S3AvatarStorage(settings)
        stack.push_async_callback(storage.close)
        app.state.avatar_storage = storage

        if settings.use_mock_chats_client:
            app.state.chats_client = InMemoryChatsClient(UuidGenerator())
        else:
            client = await stack.enter_async_context(
                httpx.AsyncClient(base_url=settings.chats_service_url, timeout=5.0)
            )
            app.state.chats_client = HttpChatsClient(client)

        yield


app = FastAPI(title="users", lifespan=lifespan)
setup_observability(app, service="users")
register_error_handlers(app)
app.include_router(auth_router)
app.include_router(internal_router)
app.include_router(users_router)
app.include_router(avatars_router)
app.include_router(blocks_router)
app.include_router(contacts_router)


@app.get("/health")
async def health(request: Request) -> dict[str, str]:
    database = getattr(request.app.state, "database", None)
    storage = getattr(request.app.state, "avatar_storage", None)
    try:
        async with asyncio.timeout(_HEALTH_TIMEOUT_SECONDS):
            if database is not None:
                await database.check_health()
            if storage is not None and hasattr(storage, "check_health"):
                await storage.check_health()
    except AppError:
        raise
    except (SQLAlchemyError, OSError, TimeoutError) as exc:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
    return {"status": "ok"}
