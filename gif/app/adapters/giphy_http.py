import httpx
from kokogram_shared import AppError, ErrorCode


class GiphyHttpClient:
    def __init__(self, client: httpx.AsyncClient, api_key: str = ""):
        self.client = client
        self.api_key = api_key.strip()

    async def _get(self, path: str, params: dict) -> list[dict]:
        query = dict(params)
        if self.api_key:
            query["api_key"] = self.api_key
        try:
            resp = await self.client.get(path, params=query)
            resp.raise_for_status()
            return resp.json().get("data", [])
        except (httpx.TimeoutException, httpx.HTTPStatusError, httpx.RequestError):
            raise AppError(ErrorCode.GIF_UNAVAILABLE)

    async def search(self, q: str, limit: int) -> list[dict]:
        return await self._get("/v1/gifs/search", {"q": q, "limit": limit})

    async def trending(self, limit: int) -> list[dict]:
        return await self._get("/v1/gifs/trending", {"limit": limit})
