import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from kokogram_shared.fastapi_handlers import register_error_handlers
from kokogram_shared.fastapi_middleware import setup_observability

from gif.app.api.routes import router as api_router

logger = logging.getLogger("gif")


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    logger.info("Shutting down gif service")


app = FastAPI(title="gif", lifespan=lifespan)
register_error_handlers(app)
setup_observability(app, service="gif")


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


app.include_router(api_router)
