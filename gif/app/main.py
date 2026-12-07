import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Annotated

import httpx
import redis.asyncio as aioredis
from fastapi import Depends, FastAPI
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability
from redis.exceptions import RedisError

from gif.app.api.dependencies import get_redis_client
from gif.app.api.routes import router as api_router
from gif.app.config import settings

logger = logging.getLogger("gif")
_HEALTH_TIMEOUT_SECONDS = 2.5


@asynccontextmanager
async def lifespan(app: FastAPI):
    redis_client = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        async with (
            httpx.AsyncClient(
                base_url=settings.effective_giphy_base_url,
                timeout=settings.GIPHY_TIMEOUT,
            ) as giphy_http,
            httpx.AsyncClient(timeout=settings.GIPHY_TIMEOUT) as cdn_http,
        ):
            app.state.redis = redis_client
            app.state.giphy_http = giphy_http
            app.state.cdn_http = cdn_http
            yield
    finally:
        app.state.redis = None
        await redis_client.aclose()
    logger.info("Shutting down gif service")


app = FastAPI(title="gif", lifespan=lifespan)
register_error_handlers(app)
setup_observability(app, service="gif")


@app.get("/health")
async def health(
    redis_client: Annotated[aioredis.Redis, Depends(get_redis_client)],
) -> dict[str, str]:
    try:
        async with asyncio.timeout(_HEALTH_TIMEOUT_SECONDS):
            await redis_client.ping()
    except (RedisError, OSError, TimeoutError) as exc:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
    return {"status": "ok"}


app.include_router(api_router)
