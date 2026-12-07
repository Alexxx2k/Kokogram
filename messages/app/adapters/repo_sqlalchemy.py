from typing import Any

from kokogram_shared import Clock
from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    MetaData,
    String,
    Table,
    Uuid,
    delete,
    select,
)
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.ext.asyncio import AsyncSession

from messages.app.adapters.repo_memory import decode_cursor, encode_cursor
from messages.app.models import AttachmentDTO, EntityDTO, MessageDTO

_metadata = MetaData()

_messages_table = Table(
    "messages",
    _metadata,
    Column("id", Uuid, primary_key=True),
    Column("chat_id", Uuid, nullable=False),
    Column("sender_id", Uuid, nullable=False),
    Column("reply_to_id", Uuid),
    Column("is_reply", Boolean, nullable=False),
    Column("text", String(2000)),
    Column("entities", JSONB),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("edited_at", DateTime(timezone=True)),
)

_attachments_table = Table(
    "attachments",
    _metadata,
    Column("message_id", Uuid, primary_key=True),
    Column("kind", String(4), nullable=False),
    Column("storage_key", String(255)),
    Column("preview_key", String(255)),
    Column("url", String(1024)),
    Column("file_name", String(255)),
    Column("mime_type", String(255)),
    Column("size_bytes", BigInteger),
)

_hidden_table = Table(
    "message_hidden",
    _metadata,
    Column("message_id", Uuid, primary_key=True),
    Column("user_id", Uuid, primary_key=True),
    Column("hidden_at", DateTime(timezone=True), nullable=False),
)


class SqlAlchemyMessageRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.session = session
        self.clock = clock

    async def save(self, message: MessageDTO) -> None:
        entities_json = [e.model_dump() for e in message.entities] if message.entities else []

        stmt = insert(_messages_table).values(
            id=message.id,
            chat_id=message.chat_id,
            sender_id=message.sender_id,
            reply_to_id=message.reply_to_id,
            is_reply=message.is_reply,
            text=message.text,
            entities=entities_json,
            created_at=message.created_at,
            edited_at=message.edited_at,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["id"],
            set_={
                "text": stmt.excluded.text,
                "entities": stmt.excluded.entities,
                "edited_at": stmt.excluded.edited_at,
            },
        )
        await self.session.execute(stmt)

        if message.attachment:
            existing = await self.session.execute(
                select(_attachments_table).where(_attachments_table.c.message_id == message.id)
            )
            if not existing.mappings().first():
                att_stmt = insert(_attachments_table).values(
                    message_id=message.id,
                    kind=message.attachment.kind,
                    storage_key=message.attachment.storage_key,
                    preview_key=message.attachment.preview_key,
                    url=message.attachment.url,
                    file_name=message.attachment.file_name,
                    mime_type=message.attachment.mime_type,
                    size_bytes=message.attachment.size_bytes,
                )
                await self.session.execute(att_stmt)

        await self.session.commit()

    async def get_by_id(self, message_id: str) -> MessageDTO | None:
        stmt = select(_messages_table).where(_messages_table.c.id == message_id)
        result = await self.session.execute(stmt)
        row = result.mappings().first()
        if not row:
            return None
        messages = await self._rows_to_dtos_with_attachments([row])
        return messages[0]

    async def get_by_ids(self, message_ids: list[str]) -> dict[str, MessageDTO]:
        unique_ids = list(dict.fromkeys(message_ids))
        if not unique_ids:
            return {}
        stmt = select(_messages_table).where(_messages_table.c.id.in_(unique_ids))
        result = await self.session.execute(stmt)
        rows = result.mappings().all()
        messages = await self._rows_to_dtos_with_attachments(rows)
        return {msg.id: msg for msg in messages}

    async def get_history(
        self, chat_id: str, user_id: str, limit: int, before_cursor: str | None
    ) -> tuple[list[MessageDTO], str | None]:
        return await self._fetch_page(
            chat_id, limit, before_cursor=before_cursor, exclude_user_id=user_id
        )

    async def get_recent_raw(self, chat_id: str, limit: int) -> tuple[list[MessageDTO], str | None]:
        return await self._fetch_page(chat_id, limit)

    async def _fetch_page(
        self,
        chat_id: str,
        limit: int,
        before_cursor: str | None = None,
        exclude_user_id: str | None = None,
    ) -> tuple[list[MessageDTO], str | None]:
        stmt = select(_messages_table).where(_messages_table.c.chat_id == chat_id)

        if exclude_user_id is not None:
            hidden_subquery = select(_hidden_table.c.message_id).where(
                _hidden_table.c.user_id == exclude_user_id
            )
            stmt = stmt.where(~_messages_table.c.id.in_(hidden_subquery))

        if before_cursor:
            cursor_time, cursor_id = decode_cursor(before_cursor)
            stmt = stmt.where(
                (_messages_table.c.created_at < cursor_time)
                | (
                    (_messages_table.c.created_at == cursor_time)
                    & (_messages_table.c.id < cursor_id)
                )
            )

        stmt = stmt.order_by(
            _messages_table.c.created_at.desc(), _messages_table.c.id.desc()
        ).limit(limit + 1)

        result = await self.session.execute(stmt)
        rows = result.mappings().all()

        has_next = len(rows) > limit
        result_rows = rows[:limit]
        messages = await self._rows_to_dtos_with_attachments(result_rows)

        next_cursor = encode_cursor(messages[-1]) if has_next and messages else None
        return messages, next_cursor

    async def get_hidden_message_ids(self, user_id: str, message_ids: list[str]) -> set[str]:
        if not message_ids:
            return set()
        stmt = select(_hidden_table.c.message_id).where(
            _hidden_table.c.user_id == user_id,
            _hidden_table.c.message_id.in_(message_ids),
        )
        result = await self.session.execute(stmt)
        return {str(row[0]) for row in result.all()}

    async def is_hidden_for_user(self, message_id: str, user_id: str) -> bool:
        stmt = select(_hidden_table).where(
            _hidden_table.c.message_id == message_id,
            _hidden_table.c.user_id == user_id,
        )
        result = await self.session.execute(stmt)
        return result.first() is not None

    async def mark_deleted_for_all(self, message_id: str) -> None:
        await self.session.execute(
            delete(_messages_table).where(_messages_table.c.id == message_id)
        )
        await self.session.execute(
            _messages_table.update()
            .where(_messages_table.c.reply_to_id == message_id)
            .values(reply_to_id=None)
        )
        await self.session.commit()

    async def hide_for_user(self, message_id: str, user_id: str) -> None:
        stmt = insert(_hidden_table).values(
            message_id=message_id,
            user_id=user_id,
            hidden_at=self.clock.now(),
        )
        stmt = stmt.on_conflict_do_nothing()
        await self.session.execute(stmt)
        await self.session.commit()

    async def _rows_to_dtos_with_attachments(self, rows: Any) -> list[MessageDTO]:
        if not rows:
            return []
        messages = [self._row_to_dto(row) for row in rows]
        msg_ids = [row["id"] for row in rows]

        att_stmt = select(_attachments_table).where(_attachments_table.c.message_id.in_(msg_ids))
        att_result = await self.session.execute(att_stmt)
        att_by_msg_id = {
            str(att_row["message_id"]): att_row for att_row in att_result.mappings().all()
        }

        for message in messages:
            att_row = att_by_msg_id.get(message.id)
            if att_row:
                message.attachment = AttachmentDTO(
                    kind=att_row["kind"],
                    storage_key=att_row["storage_key"],
                    preview_key=att_row["preview_key"],
                    url=att_row["url"],
                    file_name=att_row["file_name"],
                    mime_type=att_row["mime_type"],
                    size_bytes=att_row["size_bytes"],
                )
        return messages

    def _row_to_dto(self, row: Any) -> MessageDTO:
        entities_data = row["entities"] or []
        entities = [EntityDTO(**e) for e in entities_data]
        return MessageDTO(
            id=str(row["id"]),
            chat_id=str(row["chat_id"]),
            sender_id=str(row["sender_id"]),
            reply_to_id=str(row["reply_to_id"]) if row["reply_to_id"] else None,
            is_reply=row["is_reply"],
            text=row["text"],
            entities=entities,
            created_at=row["created_at"],
            edited_at=row["edited_at"],
        )
