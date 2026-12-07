import base64
import json
from datetime import datetime

from messages.app.models import MessageDTO


def encode_cursor(message: MessageDTO) -> str:
    time_str = message.created_at.isoformat()
    if time_str.endswith("+00:00"):
        time_str = time_str[:-6] + "Z"

    raw_data = json.dumps({"t": time_str, "id": message.id})
    return base64.urlsafe_b64encode(raw_data.encode()).decode()


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    from kokogram_shared import AppError, ErrorCode

    try:
        decoded = base64.urlsafe_b64decode(cursor.encode()).decode()
        data = json.loads(decoded)
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("t"), str)
            or not isinstance(data.get("id"), str)
        ):
            raise ValueError("Invalid cursor payload")

        time_str = data["t"]
        if time_str.endswith("Z"):
            time_str = time_str[:-1] + "+00:00"

        dt = datetime.fromisoformat(time_str)
        if dt.tzinfo is None:
            raise ValueError("Naive datetime in cursor")
        return dt, data["id"]
    except (ValueError, KeyError, TypeError, base64.binascii.Error) as exc:
        raise AppError(
            ErrorCode.VALIDATION_ERROR,
            details=[{"field": "before", "reason": "invalid_cursor"}],
        ) from exc


class MemoryMessageRepository:
    def __init__(self) -> None:
        self._messages: dict[str, MessageDTO] = {}
        self._chat_messages: dict[str, list[str]] = {}
        self._hidden: set[tuple[str, str]] = set()

    def _encode_cursor(self, message: MessageDTO) -> str:
        return encode_cursor(message)

    def _decode_cursor(self, cursor: str) -> tuple[datetime, str]:
        return decode_cursor(cursor)

    def _paginate_chat(
        self,
        chat_id: str,
        limit: int,
        before_cursor: str | None = None,
        exclude_user_id: str | None = None,
    ) -> tuple[list[MessageDTO], str | None]:
        chat_msg_ids = self._chat_messages.get(chat_id, [])
        messages = [self._messages[mid] for mid in chat_msg_ids if mid in self._messages]
        messages.sort(key=lambda m: (m.created_at, m.id), reverse=True)

        if before_cursor:
            cursor_time, cursor_id = decode_cursor(before_cursor)
            messages = [m for m in messages if (m.created_at, m.id) < (cursor_time, cursor_id)]

        if exclude_user_id is not None:
            messages = [m for m in messages if (exclude_user_id, m.id) not in self._hidden]

        has_next = len(messages) > limit
        result_messages = messages[:limit]
        next_cursor = encode_cursor(result_messages[-1]) if has_next and result_messages else None
        return [m.model_copy(deep=True) for m in result_messages], next_cursor

    async def save(self, message: MessageDTO) -> None:
        is_new = message.id not in self._messages
        self._messages[message.id] = message.model_copy(deep=True)

        if is_new:
            if message.chat_id not in self._chat_messages:
                self._chat_messages[message.chat_id] = []
            self._chat_messages[message.chat_id].append(message.id)

    async def get_by_id(self, message_id: str) -> MessageDTO | None:
        msg = self._messages.get(message_id)
        if msg:
            return msg.model_copy(deep=True)
        return None

    async def get_by_ids(self, message_ids: list[str]) -> dict[str, MessageDTO]:
        return {
            mid: self._messages[mid].model_copy(deep=True)
            for mid in dict.fromkeys(message_ids)
            if mid in self._messages
        }

    async def get_history(
        self, chat_id: str, user_id: str, limit: int, before_cursor: str | None
    ) -> tuple[list[MessageDTO], str | None]:
        return self._paginate_chat(
            chat_id, limit, before_cursor=before_cursor, exclude_user_id=user_id
        )

    async def get_recent_raw(self, chat_id: str, limit: int) -> tuple[list[MessageDTO], str | None]:
        return self._paginate_chat(chat_id, limit)

    async def get_hidden_message_ids(self, user_id: str, message_ids: list[str]) -> set[str]:
        return {mid for mid in message_ids if (user_id, mid) in self._hidden}

    async def is_hidden_for_user(self, message_id: str, user_id: str) -> bool:
        return (user_id, message_id) in self._hidden

    async def mark_deleted_for_all(self, message_id: str) -> None:
        if message_id in self._messages:
            message = self._messages.pop(message_id)

            chat_ids = self._chat_messages.get(message.chat_id, [])
            if message_id in chat_ids:
                chat_ids.remove(message_id)

            self._hidden = {(uid, mid) for uid, mid in self._hidden if mid != message_id}

            for msg in self._messages.values():
                if msg.reply_to_id == message_id:
                    msg.reply_to_id = None

    async def hide_for_user(self, message_id: str, user_id: str) -> None:
        self._hidden.add((user_id, message_id))
