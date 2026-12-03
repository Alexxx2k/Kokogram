from datetime import datetime

import httpx
from kokogram_shared import AppError, ErrorCode, get_request_id

from messages.app.models import MemberDTO, MembershipDTO


class HttpChatsClient:
    def __init__(self, base_url: str, client: httpx.AsyncClient) -> None:
        self.base_url = base_url.rstrip("/")
        self.client = client

    def _headers(self) -> dict[str, str]:
        request_id = get_request_id()
        return {"X-Request-ID": request_id} if request_id else {}

    async def check_membership(self, chat_id: str, user_id: str) -> MembershipDTO:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/chats/{chat_id}/membership/{user_id}",
                headers=self._headers(),
            )
            if resp.status_code == 404:
                return MembershipDTO(is_member=False, chat_type="unknown", members=[])
            resp.raise_for_status()
            data = resp.json()

            members = [
                MemberDTO(
                    user_id=m["user_id"],
                    role=m["role"],
                    last_read_at=datetime.fromisoformat(m["last_read_at"])
                    if m.get("last_read_at")
                    else None,
                )
                for m in data.get("members", [])
            ]
            return MembershipDTO(
                is_member=data["is_member"],
                chat_type=data["chat_type"],
                members=members,
            )
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def update_last_read(self, chat_id: str, user_id: str, last_read_at: datetime) -> None:
        try:
            resp = await self.client.put(
                f"{self.base_url}/internal/chats/{chat_id}/members/{user_id}/last-read",
                json={"last_read_at": last_read_at.isoformat()},
                headers=self._headers(),
            )
            resp.raise_for_status()
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
