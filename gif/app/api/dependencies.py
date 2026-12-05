from typing import AsyncGenerator

import httpx
import redis.asyncio as aioredis
from fastapi import Depends, Request

from gif.app.adapters.cache_redis import RedisGifCache
from gif.app.adapters.cdn_http import CdnHttpClient
from gif.app.adapters.giphy_http import GiphyHttpClient
from gif.app.config import settings
from gif.app.services.check import CheckService
from gif.app.services.search import SearchService


async def get_giphy_client(request: Request) -> AsyncGenerator[GiphyHttpClient, None]:
    existing_client = getattr(request.app.state, "giphy_http", None)
    if existing_client is not None:
        yield GiphyHttpClient(existing_client, api_key=settings.GIPHY_API_KEY)
        return
    async with httpx.AsyncClient(
        base_url=settings.effective_giphy_base_url, timeout=settings.GIPHY_TIMEOUT
    ) as client:
        yield GiphyHttpClient(client, api_key=settings.GIPHY_API_KEY)


async def get_cdn_client(request: Request) -> AsyncGenerator[CdnHttpClient, None]:
    existing_client = getattr(request.app.state, "cdn_http", None)
    if existing_client is not None:
        yield CdnHttpClient(existing_client)
        return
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
    return CheckService(
        cdn=cdn,
        cache=cache,
        allow_insecure_urls=settings.effective_allow_insecure_urls,
    )
