import inspect
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from typing import Annotated, Any

from fastapi import Depends, FastAPI
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from redis.asyncio import Redis
from redis.exceptions import RedisError

from presence.app.adapters.rabbitmq_consumer import RabbitMQEventConsumer
from presence.app.api.dependencies import (
    close_http_client,
    close_redis_client,
    get_clock,
    get_connection_service,
    get_event_dispatcher,
    get_gateway_client,
    get_http_client,
    get_presence_config,
    get_presence_store,
    get_redis_client,
)
from presence.app.api.router import router as presence_router
from presence.app.config import PresenceConfig
from presence.app.services.expiration_watcher import ExpirationWatcher


async def _resolve_dep(app: FastAPI, dep: Callable[..., Any], *args: Any) -> Any:
    override = app.dependency_overrides.get(dep)
    target = override if override is not None else dep
    call_args = () if override is not None and not inspect.signature(override).parameters else args
    result = target(*call_args)
    if inspect.isawaitable(result):
        return await result
    return result


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    watcher: ExpirationWatcher | None = None
    consumer: RabbitMQEventConsumer | None = None
    app.state.event_consumer = None

    config: PresenceConfig = await _resolve_dep(app, get_presence_config)
    try:
        if config.enable_expiration_watcher or config.enable_event_consumer:
            clock = await _resolve_dep(app, get_clock)
            redis = await _resolve_dep(app, get_redis_client, config)
            store = await _resolve_dep(app, get_presence_store, config, redis, clock)
            http_client = await _resolve_dep(app, get_http_client)
            gateway_client = await _resolve_dep(app, get_gateway_client, config, http_client)

            if config.enable_expiration_watcher:
                service = await _resolve_dep(
                    app, get_connection_service, store, gateway_client, clock, config
                )
                watcher = ExpirationWatcher(
                    connection_service=service,
                    interval_seconds=config.expiration_check_interval_seconds,
                )
                watcher.start()

            if config.enable_event_consumer:
                dispatcher = await _resolve_dep(app, get_event_dispatcher, store, gateway_client)
                consumer = RabbitMQEventConsumer(
                    rabbitmq_url=config.rabbitmq_url,
                    dispatcher=dispatcher,
                    exchange_name=config.rabbitmq_exchange,
                    queue_name=config.rabbitmq_queue,
                    prefetch_count=config.rabbitmq_prefetch_count,
                    retry_delay_seconds=config.rabbitmq_retry_delay_seconds,
                )
                await consumer.start()
                app.state.event_consumer = consumer

        yield
    finally:
        if consumer is not None:
            await consumer.stop()
        app.state.event_consumer = None

        if watcher is not None:
            await watcher.stop()

        await close_redis_client()
        await close_http_client()


app = FastAPI(title="presence", lifespan=lifespan)
setup_observability(app, service="presence")
register_error_handlers(app)


@app.get("/health")
async def health(
    config: Annotated[PresenceConfig, Depends(get_presence_config)],
    redis: Annotated[Redis | None, Depends(get_redis_client)],
) -> dict[str, str]:
    if not config.use_in_memory_store and redis is not None:
        try:
            await redis.ping()
        except (RedisError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    if config.enable_event_consumer:
        consumer = getattr(app.state, "event_consumer", None)
        if consumer is None or not consumer.is_connected:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)

    return {"status": "ok"}


app.include_router(presence_router)
