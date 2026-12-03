from contextlib import asynccontextmanager

import aio_pika
import httpx
import redis.asyncio as aioredis
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from sqlalchemy import text

from messages.app.adapters.cache_redis_recent import RedisRecentMessagesCache
from messages.app.adapters.rabbit_consumer import RabbitChatDeletedConsumer
from messages.app.api.dependencies import engine, get_file_storage
from messages.app.api.routes import router
from messages.app.config import settings
from messages.app.services.chat_cleanup_service import ChatCleanupService


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http_client = httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0))

    if not settings.USE_MOCKS:
        app.state.redis = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
        app.state.rabbit_conn = await aio_pika.connect_robust(settings.RABBITMQ_URL)
        app.state.rabbit_channel = await app.state.rabbit_conn.channel()
        await app.state.rabbit_channel.declare_exchange(
            "kokogram.events", aio_pika.ExchangeType.TOPIC, durable=True
        )

        recent_cache = RedisRecentMessagesCache(
            app.state.redis, ttl_seconds=settings.RECENT_CACHE_TTL
        )
        cleanup_service = ChatCleanupService(
            file_storage=get_file_storage(),
            recent_cache=recent_cache,
        )
        consumer = RabbitChatDeletedConsumer(app.state.rabbit_channel, cleanup_service)
        await consumer.start()

    try:
        yield
    finally:
        await app.state.http_client.aclose()
        if not settings.USE_MOCKS:
            await app.state.rabbit_conn.close()
            await app.state.redis.aclose()
            await engine.dispose()


app = FastAPI(title="messages", lifespan=lifespan)
register_error_handlers(app)
setup_observability(app, service="messages")

app.include_router(router)


@app.get("/health", response_model=None)
async def health() -> dict | JSONResponse:
    if settings.USE_MOCKS:
        return {"status": "ok"}
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        await app.state.redis.ping()
        if app.state.rabbit_conn.is_closed:
            raise RuntimeError("RabbitMQ connection is closed")
        return {"status": "ok"}
    except Exception:
        return JSONResponse(status_code=503, content={"status": "unhealthy"})
