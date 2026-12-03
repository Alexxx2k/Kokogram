from kokogram_shared import Clock, SystemClock

from messages.app.models import MessageDTO


def _strip_user_fields(message: MessageDTO) -> MessageDTO:
    cleaned = message.model_copy(deep=True)
    cleaned.status = None
    cleaned.reply_to = None
    if cleaned.attachment is not None and cleaned.attachment.kind == "file":
        cleaned.attachment.url = None
        cleaned.attachment.preview_url = None
    return cleaned


class MemoryRecentMessagesCache:
    def __init__(self, clock: Clock | None = None, ttl_seconds: int = 300) -> None:
        self._clock = clock or SystemClock()
        self.ttl = ttl_seconds
        self._store: dict[str, tuple[list[MessageDTO], str | None, float]] = {}

    async def get(self, chat_id: str) -> tuple[list[MessageDTO], str | None] | None:
        entry = self._store.get(chat_id)
        if entry is None:
            return None
        messages, next_cursor, expire_at = entry
        if self._clock.now().timestamp() >= expire_at:
            del self._store[chat_id]
            return None
        return [m.model_copy(deep=True) for m in messages], next_cursor

    async def set(self, chat_id: str, messages: list[MessageDTO], next_cursor: str | None) -> None:
        cleaned = [_strip_user_fields(m) for m in messages]
        expire_at = self._clock.now().timestamp() + self.ttl
        self._store[chat_id] = (cleaned, next_cursor, expire_at)

    async def invalidate(self, chat_id: str) -> None:
        self._store.pop(chat_id, None)
