from datetime import datetime

import httpx
from kokogram_shared import AppError, ErrorCode

from messages.app.models import MemberDTO, MembershipDTO
from messages.app.ports.chats_client import ChatsClient


class HttpChatsClient(ChatsClient):
    def __init__(self, base_url: str, client: httpx.AsyncClient):
        self.base_url = base_url
        self.client = client

    async def check_membership(self, chat_id: str, user_id: str) -> MembershipDTO:
        try:
            resp = await self.client.get(
                f"{self.base_url}/internal/chats/{chat_id}/membership/{user_id}"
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
        except (httpx.RequestError, httpx.HTTPStatusError):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)

    async def update_last_read(self, chat_id: str, user_id: str, last_read_at: datetime) -> None:
        try:
            resp = await self.client.put(
                f"{self.base_url}/internal/chats/{chat_id}/members/{user_id}/last-read",
                json={"last_read_at": last_read_at.isoformat()},
            )
            resp.raise_for_status()
        except (httpx.RequestError, httpx.HTTPStatusError):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
