import logging

from chats.app.domain import ChatEvent

logger = logging.getLogger(__name__)


class NoopEventPublisher:
    """Fallback publisher used when event recording is disabled and broker is not wired."""

    async def publish(self, event: ChatEvent) -> None:
        logger.debug(
            "Skipping event %s for chat %s (broker adapter not configured)",
            event.type,
            event.payload.get("chat_id"),
            extra={"event_id": str(event.event_id)},
        )
