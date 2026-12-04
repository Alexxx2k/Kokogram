import json
import logging

import aio_pika
from kokogram_shared import reset_event_id, set_event_id

from messages.app.services.chat_cleanup_service import ChatCleanupService

logger = logging.getLogger("messages")


class RabbitChatDeletedConsumer:
    def __init__(self, channel: aio_pika.abc.AbstractChannel, cleanup_service: ChatCleanupService):
        self.channel = channel
        self.cleanup_service = cleanup_service
        self.queue_name = "messages.chat_deleted"

    async def start(self) -> None:
        exchange = await self.channel.get_exchange("kokogram.events")
        queue = await self.channel.declare_queue(self.queue_name, durable=True)
        await queue.bind(exchange, routing_key="chat.deleted")

        async def on_message(message: aio_pika.IncomingMessage) -> None:
            async with message.process(requeue=True):
                body = json.loads(message.body)
                event_id = body.get("event_id")
                token = set_event_id(event_id)
                try:
                    if body.get("type") == "chat.deleted":
                        await self.cleanup_service.handle_chat_deleted(body.get("payload", {}))
                except Exception as e:
                    logger.error(f"consumer_error: {e}", exc_info=True)
                    raise
                finally:
                    reset_event_id(token)

        await queue.consume(on_message)
        logger.info("rabbit_consumer_started", extra={"queue": self.queue_name})
