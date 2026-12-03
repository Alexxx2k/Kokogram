from contextlib import asynccontextmanager
import aio_pika
import redis.asyncio as aioredis
from fastapi import FastAPI
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability

from messages.app.api.routes import router
from messages.app.api.dependencies import get_cleanup_service, get_recent_cache, get_file_storage
from messages.app.adapters.rabbit_consumer import RabbitChatDeletedConsumer
from messages.app.config import settings


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.redis = aioredis.from_url(settings.REDIS_URL, decode_responses=True)

    app.state.rabbit_conn = await aio_pika.connect_robust(settings.RABBITMQ_URL)
    app.state.rabbit_channel = await app.state.rabbit_conn.channel()
    await app.state.rabbit_channel.declare_exchange(
        "kokogram.events",
        aio_pika.ExchangeType.TOPIC,
        durable=True
    )

    cleanup_service = get_cleanup_service(
        file_storage=get_file_storage(),
        recent_cache=get_recent_cache(app.state.redis)
    )
    consumer = RabbitChatDeletedConsumer(app.state.rabbit_channel, cleanup_service)
    await consumer.start()

    yield

    await app.state.rabbit_conn.close()
    await app.state.redis.aclose()


app = FastAPI(title="messages", lifespan=lifespan)
register_error_handlers(app)
setup_observability(app, service="messages")

app.include_router(router)


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}
