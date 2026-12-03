import json
from typing import List

import redis.asyncio as redis

from messages.app.models import MessageDTO


class RedisRecentMessagesCache:
    def __init__(self, client: redis.Redis, ttl_seconds: int):
        self.client = client
        self.ttl = ttl_seconds

    async def get(self, chat_id: str) -> List[dict] | None:
        data = await self.client.get(f"recent:{chat_id}")
        if data is None:
            return None
        return json.loads(data)

    async def set(self, chat_id: str, messages: List[MessageDTO]) -> None:
        # Сохраняем «сырые» данные с is_reply и reply_to_id, но без ссылок и статусов
        raw = []
        for m in messages:
            d = m.model_dump(mode="json")
            d["is_reply"] = m.is_reply
            d["reply_to_id"] = m.reply_to_id
            raw.append(d)
        await self.client.set(f"recent:{chat_id}", json.dumps(raw), ex=self.ttl)

    async def invalidate(self, chat_id: str) -> None:
        await self.client.delete(f"recent:{chat_id}")
