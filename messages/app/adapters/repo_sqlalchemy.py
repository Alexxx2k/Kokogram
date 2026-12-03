from datetime import datetime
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

from messages.app.models import AttachmentDTO, MessageDTO
from messages.app.ports.message_repo import MessageRepository


class SqlAlchemyMessageRepository(MessageRepository):
    def __init__(self, session: AsyncSession, clock: Clock):
        self.session = session
        self.clock = clock

    async def save(self, message: MessageDTO) -> None:
        table = self._table()
        stmt = insert(table).values(
            id=message.id,
            chat_id=message.chat_id,
            sender_id=message.sender_id,
            reply_to_id=message.reply_to_id,
            is_reply=message.is_reply,
            text=message.text,
            entities=message.entities,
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
            att_table = self._attachment_table()
            await self.session.execute(
                delete(att_table).where(att_table.c.message_id == message.id)
            )

            att_stmt = insert(att_table).values(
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
        table = self._table()
        stmt = select(table).where(table.c.id == message_id)
        result = await self.session.execute(stmt)
        row = result.mappings().first()
        if not row:
            return None
        return await self._row_to_dto_with_attachment(row)

    async def get_history(
        self, chat_id: str, user_id: str, limit: int, before_cursor: str | None
    ) -> tuple[list[MessageDTO], str | None]:
        table = self._table()
        hidden = self._hidden_table()

        stmt = select(table).where(table.c.chat_id == chat_id)

        hidden_subquery = select(hidden.c.message_id).where(hidden.c.user_id == user_id)
        stmt = stmt.where(~table.c.id.in_(hidden_subquery))

        if before_cursor:
            cursor_time, cursor_id = self._decode_cursor(before_cursor)
            stmt = stmt.where(
                (table.c.created_at < cursor_time)
                | ((table.c.created_at == cursor_time) & (table.c.id < cursor_id))
            )

        stmt = stmt.order_by(table.c.created_at.desc(), table.c.id.desc()).limit(limit + 1)

        result = await self.session.execute(stmt)
        rows = result.mappings().all()

        has_next = len(rows) > limit
        result_rows = rows[:limit]
        messages = [await self._row_to_dto_with_attachment(row) for row in result_rows]

        next_cursor = None
        if has_next and messages:
            next_cursor = self._encode_cursor(messages[-1])

        return messages, next_cursor

    async def mark_deleted_for_all(self, message_id: str) -> None:
        table = self._table()
        await self.session.execute(delete(table).where(table.c.id == message_id))
        await self.session.execute(
            table.update().where(table.c.reply_to_id == message_id).values(reply_to_id=None)
        )
        await self.session.commit()

    async def hide_for_user(self, message_id: str, user_id: str) -> None:
        hidden = self._hidden_table()
        stmt = insert(hidden).values(
            message_id=message_id,
            user_id=user_id,
            hidden_at=self.clock.now(),
        )
        stmt = stmt.on_conflict_do_nothing()
        await self.session.execute(stmt)
        await self.session.commit()

    def _table(self) -> Table:
        return Table(
            "messages",
            MetaData(),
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

    def _hidden_table(self) -> Table:
        return Table(
            "message_hidden",
            MetaData(),
            Column("message_id", Uuid, primary_key=True),
            Column("user_id", Uuid, primary_key=True),
            Column("hidden_at", DateTime(timezone=True), nullable=False),
        )

    def _attachment_table(self) -> Table:
        return Table(
            "attachments",
            MetaData(),
            Column("message_id", Uuid, primary_key=True),
            Column("kind", String(4), nullable=False),
            Column("storage_key", String(255)),
            Column("preview_key", String(255)),
            Column("url", String(1024)),
            Column("file_name", String(255)),
            Column("mime_type", String(255)),
            Column("size_bytes", BigInteger),
        )

    def _row_to_dto(self, row: Any) -> MessageDTO:
        return MessageDTO(
            id=str(row["id"]),
            chat_id=str(row["chat_id"]),
            sender_id=str(row["sender_id"]),
            reply_to_id=str(row["reply_to_id"]) if row["reply_to_id"] else None,
            is_reply=row["is_reply"],
            text=row["text"],
            entities=row["entities"],
            created_at=row["created_at"],
            edited_at=row["edited_at"],
        )

    async def _row_to_dto_with_attachment(self, row: Any) -> MessageDTO:
        message = self._row_to_dto(row)
        att_table = self._attachment_table()
        stmt = select(att_table).where(att_table.c.message_id == message.id)
        result = await self.session.execute(stmt)
        att_row = result.mappings().first()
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
        return message

    def _encode_cursor(self, message: MessageDTO) -> str:
        from messages.app.adapters.repo_memory import MemoryMessageRepository

        return MemoryMessageRepository()._encode_cursor(message)

    def _decode_cursor(self, cursor: str) -> tuple[datetime, str]:
        from messages.app.adapters.repo_memory import MemoryMessageRepository

        return MemoryMessageRepository()._decode_cursor(cursor)
