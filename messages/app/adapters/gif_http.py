import httpx
from kokogram_shared import AppError, ErrorCode, get_request_id


class HttpGifClient:
    def __init__(self, base_url: str, client: httpx.AsyncClient) -> None:
        self.base_url = base_url.rstrip("/")
        self.client = client

    def _headers(self) -> dict[str, str]:
        request_id = get_request_id()
        return {"X-Request-ID": request_id} if request_id else {}

    async def check_gif(self, url: str) -> dict:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/gifs/check",
                params={"url": url},
                headers=self._headers(),
            )
            resp.raise_for_status()
            return resp.json()
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            raise AppError(ErrorCode.GIF_UNAVAILABLE) from exc
