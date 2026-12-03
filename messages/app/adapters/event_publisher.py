import json
import logging
from datetime import datetime, timezone
import aio_pika
from kokogram_shared import IdGenerator
from messages.app.models import MessageDTO
from messages.app.ports.event_publisher import EventPublisher

logger = logging.getLogger("messages")

class RabbitEventPublisher(EventPublisher):
    def __init__(self, channel: aio_pika.abc.AbstractChannel, id_generator: IdGenerator):
        self.channel = channel
        self.exchange_name = "kokogram.events"
        self.id_generator = id_generator

    async def _publish(self, routing_key: str, payload: dict) -> None:
        try:
            exchange = await self.channel.get_exchange(self.exchange_name)
            envelope = {
                "event_id": self.id_generator.generate(),
                "type": routing_key,
                "occurred_at": datetime.now(timezone.utc).isoformat(),
                "payload": payload,
            }
            await exchange.publish(
                aio_pika.Message(
                    body=json.dumps(envelope).encode(),
                    content_type="application/json"
                ),
                routing_key=routing_key,
            )
        except Exception as e:
            logger.error(f"rabbitmq_publish_failed: {e}", exc_info=True)

    async def publish_message_created(self, message: MessageDTO, recipient_ids: list[str]):
        await self._publish("message.created", {"message": message.model_dump(), "recipient_ids": recipient_ids})

    async def publish_message_edited(self, message: MessageDTO, recipient_ids: list[str]):
        await self._publish("message.edited", {"message": message.model_dump(), "recipient_ids": recipient_ids})

    async def publish_message_deleted(self, message_id: str, chat_id: str, recipient_ids: list[str]):
        await self._publish("message.deleted", {"message_id": message_id, "chat_id": chat_id, "recipient_ids": recipient_ids})

    async def publish_message_read(self, chat_id: str, user_id: str, last_read_at: datetime, recipient_ids: list[str]):
        await self._publish("message.read", {"chat_id": chat_id, "user_id": user_id, "last_read_at": last_read_at.isoformat(), "recipient_ids": recipient_ids})
