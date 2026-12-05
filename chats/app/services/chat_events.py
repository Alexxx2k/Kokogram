import logging
from collections.abc import Iterable
from typing import Any
from uuid import UUID

from kokogram_shared.clock import Clock
from kokogram_shared.errors import AppError
from kokogram_shared.ids import IdGenerator

from chats.app.domain import ChatEvent
from chats.app.ports.event_publisher import EventPublisher

logger = logging.getLogger(__name__)


class ChatEvents:
    def __init__(self, publisher: EventPublisher, clock: Clock, id_generator: IdGenerator) -> None:
        self._publisher = publisher
        self._clock = clock
        self._id_generator = id_generator

    async def publish(
        self,
        event_type: str,
        chat_id: UUID,
        recipient_ids: Iterable[UUID],
        **extra_payload: Any,
    ) -> None:
        event = ChatEvent(
            event_id=self._id_generator.new_id(),
            type=event_type,
            occurred_at=self._clock.now(),
            payload={
                "chat_id": str(chat_id),
                "recipient_ids": [str(uid) for uid in recipient_ids],
                **extra_payload,
            },
        )
        try:
            await self._publisher.publish(event)
        except Exception as exc:
            error_code = str(exc.code) if isinstance(exc, AppError) else None
            logger.warning(
                "Не удалось опубликовать событие %s для чата %s: %s",
                event_type,
                chat_id,
                exc,
                extra={"event_id": str(event.event_id), "error_code": error_code},
            )
