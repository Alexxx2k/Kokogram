from typing import List

from messages.app.models import MessageDTO
from messages.app.ports.recent_messages_cache import RecentMessagesCache


class MemoryRecentMessagesCache(RecentMessagesCache):
    def __init__(self):
        self.store = {}

    async def get(self, chat_id: str) -> List[MessageDTO] | None:
        return self.store.get(chat_id)

    async def set(self, chat_id: str, messages: List[MessageDTO]) -> None:
        self.store[chat_id] = messages

    async def invalidate(self, chat_id: str) -> None:
        self.store.pop(chat_id, None)
