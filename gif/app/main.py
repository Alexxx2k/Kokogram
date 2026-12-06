import logging
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability

from gif.app.api.routes import router as api_router
from gif.app.config import settings

logger = logging.getLogger("gif")


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with (
        httpx.AsyncClient(
            base_url=settings.effective_giphy_base_url,
            timeout=settings.GIPHY_TIMEOUT,
        ) as giphy_http,
        httpx.AsyncClient(timeout=settings.GIPHY_TIMEOUT) as cdn_http,
    ):
        app.state.giphy_http = giphy_http
        app.state.cdn_http = cdn_http
        yield
    logger.info("Shutting down gif service")


app = FastAPI(title="gif", lifespan=lifespan)
register_error_handlers(app)
setup_observability(app, service="gif")


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


app.include_router(api_router)
