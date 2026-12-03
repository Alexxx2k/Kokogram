import httpx
from kokogram_shared import AppError, ErrorCode

from messages.app.ports.users_client import UsersClient


class HttpUsersClient(UsersClient):
    def __init__(self, base_url: str, client: httpx.AsyncClient):
        self.base_url = base_url
        self.client = client

    async def check_blocked(self, user_a: str, user_b: str) -> bool:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/blocks/check",
                params={"user_a": user_a, "user_b": user_b},
            )
            resp.raise_for_status()
            return resp.json().get("blocked", False)
        except (httpx.RequestError, httpx.HTTPStatusError):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
