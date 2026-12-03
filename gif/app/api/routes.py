from fastapi import APIRouter, Depends
from pydantic import BaseModel

from gif.app.api.dependencies import get_check_service, get_search_service
from gif.app.config import settings
from gif.app.services.check import CheckService
from gif.app.services.search import SearchService

router = APIRouter()


class GifDTO(BaseModel):
    id: str
    url: str
    preview_url: str


class GifListResponse(BaseModel):
    items: list[GifDTO]


class CheckResponse(BaseModel):
    valid: bool
    reason: str | None = None


@router.get("/gifs/search", response_model=GifListResponse)
async def search(q: str = "", service: SearchService = Depends(get_search_service)):
    items = await service.search(q)
    return {"items": items}


@router.get("/gifs/trending", response_model=GifListResponse)
async def trending(service: SearchService = Depends(get_search_service)):
    items = await service.trending()
    return {"items": items}


@router.get("/internal/gifs/check", response_model=CheckResponse)
async def check(url: str, service: CheckService = Depends(get_check_service)):
    return await service.check(
        url=url, allowed_hosts=settings.ALLOWED_HOSTS, cache_ttl=settings.CACHE_TTL_CHECK
    )
