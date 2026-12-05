import logging
from typing import Any
from uuid import UUID

from kokogram_shared.errors import AppError
from kokogram_shared.logging import reset_event_id, set_event_id

from presence.app.ports.gateway_client import GatewayClient, WsDelivery
from presence.app.ports.presence_store import PresenceStore

logger = logging.getLogger(__name__)

EVENT_TYPE_TO_WS_TYPE: dict[str, str] = {
    "message.created": "message_created",
    "message.edited": "message_edited",
    "message.deleted": "message_deleted",
    "message.read": "message_read",
    "chat.created": "chat_created",
    "chat.updated": "chat_updated",
    "chat.deleted": "chat_deleted",
    "chat.member_added": "chat_member_added",
    "chat.member_removed": "chat_member_removed",
    "chat.role_changed": "chat_role_changed",
}


class EventDispatcher:
    """Routes broker events (HLD §4.5) to active WebSocket connections via GatewayClient."""

    def __init__(self, store: PresenceStore, gateway_client: GatewayClient) -> None:
        self._store = store
        self._gateway_client = gateway_client

    async def handle_event(self, event: dict[str, Any]) -> int:
        if not isinstance(event, dict):
            logger.warning("event_invalid_format")
            return 0

        raw_event_id = event.get("event_id")
        event_id = str(raw_event_id) if raw_event_id not in (None, "") else None
        token = set_event_id(event_id)
        try:
            return await self._dispatch_event(event, event_id)
        finally:
            reset_event_id(token)

    async def _dispatch_event(self, event: dict[str, Any], event_id: str | None) -> int:
        event_type = event.get("type")
        if not isinstance(event_type, str) or event_type not in EVENT_TYPE_TO_WS_TYPE:
            logger.warning(
                "event_unknown_type: %s",
                event_type,
                extra={"event_id": event_id},
            )
            return 0

        payload = event.get("payload")
        if not isinstance(payload, dict):
            logger.warning(
                "event_invalid_payload: %s",
                event_type,
                extra={"event_id": event_id},
            )
            return 0

        raw_recipients = payload.get("recipient_ids")
        if not isinstance(raw_recipients, list):
            logger.warning(
                "event_missing_recipient_ids: %s",
                event_type,
                extra={"event_id": event_id},
            )
            return 0

        recipient_ids = self._parse_recipient_ids(raw_recipients, event_type, event_id)
        if not recipient_ids:
            logger.info(
                "event_no_valid_recipients: %s",
                event_type,
                extra={"event_id": event_id},
            )
            return 0

        connection_ids = await self._store.get_connections_for_users(recipient_ids)
        if not connection_ids:
            logger.info(
                "event_skipped_offline: %s",
                event_type,
                extra={"event_id": event_id},
            )
            return 0

        ws_type = EVENT_TYPE_TO_WS_TYPE[event_type]
        ws_payload = {k: v for k, v in payload.items() if k != "recipient_ids"}
        deliveries = [
            WsDelivery(connection_id=conn_id, type=ws_type, payload=ws_payload)
            for conn_id in sorted(connection_ids)
        ]

        try:
            await self._gateway_client.deliver(deliveries)
        except Exception as exc:
            error_code = str(exc.code) if isinstance(exc, AppError) else None
            logger.warning(
                "event_delivery_failed: %s (%s)",
                event_type,
                exc,
                extra={"event_id": event_id, "error_code": error_code},
            )
            raise

        logger.info(
            "event_dispatched: type=%s ws_type=%s recipients=%d connections=%d",
            event_type,
            ws_type,
            len(recipient_ids),
            len(deliveries),
            extra={"event_id": event_id},
        )
        return len(deliveries)

    def _parse_recipient_ids(
        self,
        raw_recipients: list[Any],
        event_type: str,
        event_id: str | None,
    ) -> list[UUID]:
        parsed: list[UUID] = []
        for item in raw_recipients:
            if isinstance(item, UUID):
                parsed.append(item)
                continue
            if isinstance(item, str):
                try:
                    parsed.append(UUID(item))
                    continue
                except ValueError:
                    pass
            logger.warning(
                "event_invalid_recipient_id: type=%s value=%r",
                event_type,
                item,
                extra={"event_id": event_id},
            )
        return list(dict.fromkeys(parsed))
