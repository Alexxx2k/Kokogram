import httpx
from kokogram_shared import AppError, ErrorCode

from messages.app.ports.gif_client import GifClient


class HttpGifClient(GifClient):
    def __init__(self, base_url: str, client: httpx.AsyncClient):
        self.base_url = base_url
        self.client = client

    async def check_gif(self, url: str) -> dict:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/gifs/check",
                params={"url": url},
            )
            resp.raise_for_status()
            return resp.json()
        except (httpx.RequestError, httpx.HTTPStatusError):
            raise AppError(ErrorCode.GIF_UNAVAILABLE)
