from typing import Protocol

from messages.app.models import MessageDTO


class RecentMessagesCache(Protocol):
    async def get(self, chat_id: str) -> tuple[list[MessageDTO], str | None] | None: ...
    async def set(
        self, chat_id: str, messages: list[MessageDTO], next_cursor: str | None
    ) -> None: ...
    async def invalidate(self, chat_id: str) -> None: ...
