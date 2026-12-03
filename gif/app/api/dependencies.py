from typing import AsyncGenerator

import httpx
import redis.asyncio as aioredis
from fastapi import Depends

from gif.app.adapters.cache_redis import RedisGifCache
from gif.app.adapters.cdn_http import CdnHttpClient
from gif.app.adapters.giphy_http import GiphyHttpClient
from gif.app.config import settings
from gif.app.services.check import CheckService
from gif.app.services.search import SearchService


async def get_giphy_client() -> AsyncGenerator[GiphyHttpClient, None]:
    async with httpx.AsyncClient(
        base_url=settings.GIPHY_BASE_URL, timeout=settings.GIPHY_TIMEOUT
    ) as client:
        yield GiphyHttpClient(client)


async def get_cdn_client() -> AsyncGenerator[CdnHttpClient, None]:
    async with httpx.AsyncClient(timeout=settings.GIPHY_TIMEOUT) as client:
        yield CdnHttpClient(client)


async def get_redis_cache() -> AsyncGenerator[RedisGifCache, None]:
    redis = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        yield RedisGifCache(redis)
    finally:
        await redis.aclose()


async def get_search_service(
    giphy=Depends(get_giphy_client), cache=Depends(get_redis_cache)
) -> SearchService:
    return SearchService(giphy=giphy, cache=cache)


async def get_check_service(
    cdn=Depends(get_cdn_client), cache=Depends(get_redis_cache)
) -> CheckService:
    return CheckService(cdn=cdn, cache=cache, allow_insecure_urls=settings.ALLOW_INSECURE_STUB_URLS)
