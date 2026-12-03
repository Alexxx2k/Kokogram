import json
import redis.asyncio as redis
from typing import List
from messages.app.models import MessageDTO
from messages.app.ports.recent_messages_cache import RecentMessagesCache

class RedisRecentMessagesCache(RecentMessagesCache):
    def __init__(self, redis_client: redis.Redis, ttl_seconds: int = 300):
        self.client = redis_client
        self.ttl = ttl_seconds

    async def get(self, chat_id: str) -> List[MessageDTO] | None:
        key = f"recent:{chat_id}"
        data = await self.client.get(key)
        if not data:
            return None
        raw_list = json.loads(data)
        return [MessageDTO(**m) for m in raw_list]

    async def set(self, chat_id: str, messages: List[MessageDTO]) -> None:
        key = f"recent:{chat_id}"
        clean_messages = []
        for m in messages:
            m_copy = m.model_copy(update={"status": None})
            clean_messages.append(m_copy.model_dump(mode="json"))
        await self.client.set(key, json.dumps(clean_messages), ex=self.ttl)

    async def invalidate(self, chat_id: str) -> None:
        await self.client.delete(f"recent:{chat_id}")
