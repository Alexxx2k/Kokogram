import asyncio
import json
import logging
from collections.abc import Sequence
from typing import Any

import aio_pika
from kokogram_shared.errors import AppError
from kokogram_shared.logging import reset_event_id, set_event_id

from presence.app.services.event_dispatcher import EventDispatcher

logger = logging.getLogger(__name__)

DEFAULT_BINDING_KEYS: tuple[str, ...] = ("message.*", "chat.*")


class RabbitMQEventConsumer:
    """Consumes message.* and chat.* events from RabbitMQ and routes them to EventDispatcher."""

    def __init__(
        self,
        rabbitmq_url: str,
        dispatcher: EventDispatcher,
        exchange_name: str = "kokogram.events",
        queue_name: str = "presence.events",
        binding_keys: Sequence[str] = DEFAULT_BINDING_KEYS,
        prefetch_count: int = 50,
        retry_delay_seconds: float = 0.5,
    ) -> None:
        self._rabbitmq_url = rabbitmq_url
        self._dispatcher = dispatcher
        self._exchange_name = exchange_name
        self._queue_name = queue_name
        self._binding_keys = tuple(binding_keys)
        self._prefetch_count = prefetch_count
        self._retry_delay_seconds = retry_delay_seconds

        self._connection: aio_pika.abc.AbstractRobustConnection | None = None
        self._channel: aio_pika.abc.AbstractChannel | None = None
        self._queue: aio_pika.abc.AbstractQueue | None = None
        self._consumer_tag: str | None = None

    @property
    def is_connected(self) -> bool:
        return (
            self._connection is not None
            and not self._connection.is_closed
            and self._channel is not None
            and not self._channel.is_closed
        )

    async def start(self) -> None:
        connection = await aio_pika.connect_robust(self._rabbitmq_url)
        try:
            channel = await connection.channel()
            await channel.set_qos(prefetch_count=self._prefetch_count)
            exchange = await channel.declare_exchange(
                self._exchange_name,
                aio_pika.ExchangeType.TOPIC,
                durable=True,
            )
            queue = await channel.declare_queue(self._queue_name, durable=True)
            for routing_key in self._binding_keys:
                await queue.bind(exchange, routing_key=routing_key)

            consumer_tag = await queue.consume(self._on_message, no_ack=False)
        except Exception:
            await connection.close()
            raise

        self._connection = connection
        self._channel = channel
        self._queue = queue
        self._consumer_tag = consumer_tag
        logger.info(
            "rabbitmq_consumer_started: exchange=%s queue=%s bindings=%s",
            self._exchange_name,
            self._queue_name,
            ",".join(self._binding_keys),
        )

    async def stop(self) -> None:
        if self._queue is not None and self._consumer_tag is not None:
            try:
                await self._queue.cancel(self._consumer_tag)
            except Exception as exc:
                logger.warning("rabbitmq_consumer_cancel_failed: %s", exc)

        if self._channel is not None and not self._channel.is_closed:
            try:
                await self._channel.close()
            except Exception as exc:
                logger.warning("rabbitmq_channel_close_failed: %s", exc)

        if self._connection is not None and not self._connection.is_closed:
            try:
                await self._connection.close()
            except Exception as exc:
                logger.warning("rabbitmq_connection_close_failed: %s", exc)

        self._consumer_tag = None
        self._queue = None
        self._channel = None
        self._connection = None
        logger.info("rabbitmq_consumer_stopped")

    async def _on_message(self, message: aio_pika.abc.AbstractIncomingMessage) -> None:
        try:
            decoded = message.body.decode("utf-8")
            event: Any = json.loads(decoded)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            logger.warning("rabbitmq_invalid_json: %s", exc)
            await message.reject(requeue=False)
            return

        if not isinstance(event, dict):
            logger.warning("rabbitmq_non_object_payload: type=%s", type(event).__name__)
            await message.reject(requeue=False)
            return

        raw_event_id = event.get("event_id")
        event_id = str(raw_event_id) if raw_event_id not in (None, "") else None
        token = set_event_id(event_id)
        try:
            if message.redelivered:
                logger.info(
                    "rabbitmq_event_redelivered: type=%s",
                    event.get("type"),
                    extra={"event_id": event_id},
                )

            await self._dispatcher.handle_event(event)
        except Exception as exc:
            error_code = str(exc.code) if isinstance(exc, AppError) else None
            logger.warning(
                "rabbitmq_event_requeued: type=%s error=%s",
                event.get("type"),
                exc,
                extra={"event_id": event_id, "error_code": error_code},
            )
            if self._retry_delay_seconds > 0:
                try:
                    await asyncio.sleep(self._retry_delay_seconds)
                except asyncio.CancelledError:
                    await message.nack(requeue=True)
                    raise
            await message.nack(requeue=True)
            return
        finally:
            reset_event_id(token)

        await message.ack()
