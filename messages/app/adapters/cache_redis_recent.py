import json

import redis.asyncio as redis

from messages.app.models import MessageDTO


class RedisRecentMessagesCache:
    def __init__(self, client: redis.Redis, ttl_seconds: int = 300) -> None:
        self.client = client
        self.ttl = ttl_seconds

    async def get(self, chat_id: str) -> tuple[list[MessageDTO], str | None] | None:
        data = await self.client.get(f"recent:{chat_id}")
        if data is None:
            return None
        payload = json.loads(data)
        messages = [MessageDTO(**item) for item in payload["items"]]
        return messages, payload.get("next_cursor")

    async def set(self, chat_id: str, messages: list[MessageDTO], next_cursor: str | None) -> None:
        raw = []
        for m in messages:
            d = m.model_dump(mode="json")
            d["status"] = None
            d["reply_to"] = None
            d["is_reply"] = m.is_reply
            d["reply_to_id"] = m.reply_to_id
            if m.attachment is not None:
                d["attachment"]["storage_key"] = m.attachment.storage_key
                d["attachment"]["preview_key"] = m.attachment.preview_key
                if m.attachment.kind == "file":
                    d["attachment"]["url"] = None
                    d["attachment"]["preview_url"] = None
            raw.append(d)
        payload = {"items": raw, "next_cursor": next_cursor}
        await self.client.set(f"recent:{chat_id}", json.dumps(payload), ex=self.ttl)

    async def invalidate(self, chat_id: str) -> None:
        await self.client.delete(f"recent:{chat_id}")
