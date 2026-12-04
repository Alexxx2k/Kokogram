import asyncio
import json
import logging
from datetime import UTC

import aio_pika
from aio_pika.abc import AbstractChannel, AbstractConnection, AbstractExchange
from aio_pika.exceptions import AMQPException
from kokogram_shared.errors import AppError, ErrorCode

from chats.app.domain import ChatEvent

_RABBITMQ_TIMEOUT_SECONDS = 5
_CLOSE_TIMEOUT_SECONDS = 0.5
_BROKER_ERRORS = (AMQPException, OSError)
logger = logging.getLogger(__name__)


class RabbitEventPublisher:
    def __init__(self, url: str, exchange_name: str) -> None:
        self._url = url
        self._exchange_name = exchange_name
        self._connection: AbstractConnection | None = None
        self._channel: AbstractChannel | None = None
        self._exchange: AbstractExchange | None = None
        self._lock = asyncio.Lock()

    async def publish(self, event: ChatEvent) -> None:
        body = json.dumps(
            {
                "event_id": str(event.event_id),
                "type": event.type,
                "occurred_at": event.occurred_at.astimezone(UTC).isoformat(),
                "payload": event.payload,
            }
        ).encode("utf-8")
        message = aio_pika.Message(
            body=body,
            content_type="application/json",
            delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
        )
        connection = None
        try:
            async with asyncio.timeout(_RABBITMQ_TIMEOUT_SECONDS):
                connection, exchange = await self._get_exchange()
                await exchange.publish(message, routing_key=event.type, mandatory=False)
        except asyncio.CancelledError:
            if connection is not None:
                await self._reset_connection(connection)
            raise
        except _BROKER_ERRORS as exc:
            if connection is not None:
                await self._reset_connection(connection)
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def check_health(self) -> None:
        try:
            async with asyncio.timeout(_RABBITMQ_TIMEOUT_SECONDS):
                await self._get_exchange(verify=True)
        except _BROKER_ERRORS as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def _get_exchange(
        self, *, verify: bool = False
    ) -> tuple[AbstractConnection, AbstractExchange]:
        async with self._lock:
            try:
                if self._connection is None or not self._connection.connected.is_set():
                    await self._reset_connection_locked()
                    self._connection = await aio_pika.connect(self._url)

                if self._channel is None or self._channel.is_closed:
                    self._exchange = None
                    self._channel = await self._connection.channel()

                if self._exchange is None or verify:
                    self._exchange = await self._channel.declare_exchange(
                        self._exchange_name, aio_pika.ExchangeType.TOPIC, durable=True
                    )
                return self._connection, self._exchange
            except (AMQPException, OSError, asyncio.CancelledError):
                await self._reset_connection_locked()
                raise

    async def _reset_connection(self, failed_connection: AbstractConnection) -> None:
        async with self._lock:
            if self._connection is failed_connection:
                await self._reset_connection_locked()

    async def _reset_connection_locked(self) -> None:
        connection = self._connection
        self._connection = None
        self._channel = None
        self._exchange = None
        if connection is not None and not connection.is_closed:
            try:
                async with asyncio.timeout(_CLOSE_TIMEOUT_SECONDS):
                    await connection.close()
            except Exception:
                logger.warning("Не удалось закрыть соединение RabbitMQ", exc_info=True)

    async def close(self) -> None:
        async with self._lock:
            await self._reset_connection_locked()
