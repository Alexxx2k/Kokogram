from datetime import datetime
from typing import Protocol

from messages.app.models import MessageDTO


class EventPublisher(Protocol):
    async def publish_message_created(
        self, message: MessageDTO, recipient_ids: list[str]
    ) -> None: ...

    async def publish_message_edited(
        self, message: MessageDTO, recipient_ids: list[str]
    ) -> None: ...

    async def publish_message_deleted(
        self, message_id: str, chat_id: str, recipient_ids: list[str]
    ) -> None: ...

    async def publish_message_read(
        self, chat_id: str, reader_id: str, last_read_at: datetime, recipient_ids: list[str]
    ) -> None: ...
