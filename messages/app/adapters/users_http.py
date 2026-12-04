import httpx
from kokogram_shared import AppError, ErrorCode, get_request_id


class HttpUsersClient:
    def __init__(self, base_url: str, client: httpx.AsyncClient) -> None:
        self.base_url = base_url.rstrip("/")
        self.client = client

    def _headers(self) -> dict[str, str]:
        request_id = get_request_id()
        return {"X-Request-ID": request_id} if request_id else {}

    async def check_blocked(self, user_a: str, user_b: str) -> bool:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/blocks/check",
                params={"user_a": user_a, "user_b": user_b},
                headers=self._headers(),
            )
            resp.raise_for_status()
            return resp.json().get("blocked", False)
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
