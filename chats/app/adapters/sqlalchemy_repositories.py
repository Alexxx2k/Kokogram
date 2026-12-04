from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from uuid import UUID

from kokogram_shared.errors import AppError, ErrorCode
from sqlalchemy import case, delete, select, update
from sqlalchemy.exc import (
    DisconnectionError,
    IntegrityError,
    InterfaceError,
    OperationalError,
)
from sqlalchemy.exc import (
    TimeoutError as SATimeoutError,
)
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from chats.app.adapters.sqlalchemy_models import ChatMemberModel, ChatModel
from chats.app.domain import ChatRecord, MemberRecord, MemberRole


def _extract_constraint_name(exc: IntegrityError) -> str | None:
    orig = exc.orig
    for candidate in (orig, getattr(orig, "__cause__", None)):
        if candidate is None:
            continue
        name = getattr(candidate, "constraint_name", None)
        if name:
            return str(name)
        diag = getattr(candidate, "diag", None)
        diag_name = getattr(diag, "constraint_name", None)
        if diag_name:
            return str(diag_name)
    return None


def _is_direct_key_conflict(exc: IntegrityError) -> bool:
    constraint = _extract_constraint_name(exc)
    if constraint == "uq_chats_direct_key":
        return True
    return "uq_chats_direct_key" in str(exc.orig)


def _is_user_fk_violation(exc: IntegrityError) -> bool:
    constraint = _extract_constraint_name(exc)
    if constraint == "fk_chat_members_user_id_users":
        return True
    return "fk_chat_members_user_id_users" in str(exc.orig)


@contextmanager
def _translate_db_unavailable() -> Iterator[None]:
    try:
        yield
    except (OperationalError, InterfaceError, SATimeoutError, DisconnectionError, OSError) as exc:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc


async def _list_chat_members(session: AsyncSession, chat_id: UUID) -> list[MemberRecord]:
    stmt = (
        select(ChatMemberModel)
        .where(ChatMemberModel.chat_id == chat_id)
        .order_by(ChatMemberModel.joined_at.asc(), ChatMemberModel.user_id.asc())
    )
    rows = (await session.scalars(stmt)).all()
    return [row.to_domain() for row in rows]


class _SqlAlchemyChatMembership:
    def __init__(self, session: AsyncSession, chat_row: ChatModel) -> None:
        self._session = session
        self._chat_row = chat_row
        self.chat = chat_row.to_domain()

    async def list_members(self) -> list[MemberRecord]:
        return await _list_chat_members(self._session, self.chat.id)

    async def add_member(self, member: MemberRecord) -> MemberRecord:
        if member.chat_id != self.chat.id:
            raise AppError(ErrorCode.NOT_FOUND)
        self._session.add(
            ChatMemberModel(
                chat_id=self.chat.id,
                user_id=member.user_id,
                role=str(member.role),
                joined_at=member.joined_at,
                last_read_at=member.last_read_at,
            )
        )
        try:
            await self._session.flush()
        except IntegrityError as exc:
            if _extract_constraint_name(exc) == "pk_chat_members":
                raise AppError(ErrorCode.ALREADY_MEMBER) from exc
            if _is_user_fk_violation(exc):
                raise AppError(ErrorCode.NOT_FOUND) from exc
            raise
        return member

    async def update_role(self, user_id: UUID, role: MemberRole) -> MemberRecord:
        stmt = (
            update(ChatMemberModel)
            .where(ChatMemberModel.chat_id == self.chat.id, ChatMemberModel.user_id == user_id)
            .values(role=str(role))
            .returning(ChatMemberModel)
        )
        row = await self._session.scalar(stmt)
        if row is None:
            raise AppError(ErrorCode.NOT_FOUND)
        return row.to_domain()

    async def remove_member(self, user_id: UUID) -> None:
        stmt = delete(ChatMemberModel).where(
            ChatMemberModel.chat_id == self.chat.id, ChatMemberModel.user_id == user_id
        )
        result = await self._session.execute(stmt)
        if not result.rowcount:
            raise AppError(ErrorCode.NOT_FOUND)

    async def delete_chat(self) -> None:
        await self._session.delete(self._chat_row)

    async def update_avatar_key(self, avatar_key: str) -> ChatRecord:
        self._chat_row.avatar_key = avatar_key
        self.chat = self._chat_row.to_domain()
        return self.chat


class SqlAlchemyChatRepository:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._session_factory = session_factory

    @asynccontextmanager
    async def lock_chat(self, chat_id: UUID) -> AsyncIterator[_SqlAlchemyChatMembership]:
        with _translate_db_unavailable():
            async with self._session_factory() as session, session.begin():
                chat = await session.get(ChatModel, chat_id, with_for_update=True)
                if chat is None:
                    raise AppError(ErrorCode.NOT_FOUND)
                yield _SqlAlchemyChatMembership(session, chat)

    async def create_group(self, chat: ChatRecord, owner_member: MemberRecord) -> ChatRecord:
        with _translate_db_unavailable():
            try:
                async with self._session_factory() as session:
                    async with session.begin():
                        chat_row = ChatModel(
                            id=chat.id,
                            type=str(chat.type),
                            title=chat.title,
                            avatar_key=chat.avatar_key,
                            direct_key=chat.direct_key,
                            created_at=chat.created_at,
                        )
                        member_row = ChatMemberModel(
                            chat_id=owner_member.chat_id,
                            user_id=owner_member.user_id,
                            role=str(owner_member.role),
                            joined_at=owner_member.joined_at,
                            last_read_at=owner_member.last_read_at,
                        )
                        session.add(chat_row)
                        await session.flush()
                        session.add(member_row)
                        result = chat_row.to_domain()
                    return result
            except IntegrityError as exc:
                if _is_user_fk_violation(exc):
                    raise AppError(ErrorCode.NOT_FOUND) from exc
                raise

    async def get_or_create_personal(
        self,
        chat: ChatRecord,
        members: tuple[MemberRecord, MemberRecord],
    ) -> tuple[ChatRecord, bool]:
        assert chat.direct_key is not None
        with _translate_db_unavailable():
            existing = await self.get_by_direct_key(chat.direct_key)
            if existing is not None:
                return existing, False

            try:
                async with self._session_factory() as session:
                    async with session.begin():
                        chat_row = ChatModel(
                            id=chat.id,
                            type=str(chat.type),
                            title=chat.title,
                            avatar_key=chat.avatar_key,
                            direct_key=chat.direct_key,
                            created_at=chat.created_at,
                        )
                        member_rows = [
                            ChatMemberModel(
                                chat_id=member.chat_id,
                                user_id=member.user_id,
                                role=str(member.role),
                                joined_at=member.joined_at,
                                last_read_at=member.last_read_at,
                            )
                            for member in members
                        ]
                        session.add(chat_row)
                        await session.flush()
                        session.add_all(member_rows)
                        result = chat_row.to_domain()
                    return result, True
            except IntegrityError as exc:
                if _is_direct_key_conflict(exc):
                    winner = await self.get_by_direct_key(chat.direct_key)
                    if winner is not None:
                        return winner, False
                if _is_user_fk_violation(exc):
                    raise AppError(ErrorCode.NOT_FOUND) from exc
                raise

    async def get_by_id(self, chat_id: UUID) -> ChatRecord | None:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                row = await session.get(ChatModel, chat_id)
                return row.to_domain() if row is not None else None

    async def get_by_direct_key(self, direct_key: str) -> ChatRecord | None:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                stmt = select(ChatModel).where(ChatModel.direct_key == direct_key)
                row = await session.scalar(stmt)
                return row.to_domain() if row is not None else None

    async def list_for_user(self, user_id: UUID) -> list[tuple[ChatRecord, MemberRecord]]:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                stmt = (
                    select(ChatModel, ChatMemberModel)
                    .join(ChatMemberModel, ChatMemberModel.chat_id == ChatModel.id)
                    .where(ChatMemberModel.user_id == user_id)
                    .order_by(ChatModel.created_at.desc(), ChatModel.id.desc())
                )
                rows = (await session.execute(stmt)).all()
                return [
                    (chat_row.to_domain(), member_row.to_domain()) for chat_row, member_row in rows
                ]

    async def update_title(self, chat_id: UUID, title: str) -> ChatRecord | None:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                async with session.begin():
                    stmt = (
                        update(ChatModel)
                        .where(ChatModel.id == chat_id)
                        .values(title=title)
                        .returning(ChatModel)
                    )
                    row = await session.scalar(stmt)
                    return row.to_domain() if row is not None else None

    async def delete(self, chat_id: UUID) -> bool:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                async with session.begin():
                    stmt = delete(ChatModel).where(ChatModel.id == chat_id)
                    result = await session.execute(stmt)
                    return (result.rowcount or 0) > 0


class SqlAlchemyMemberRepository:
    def __init__(self, session_factory: async_sessionmaker[AsyncSession]) -> None:
        self._session_factory = session_factory

    async def get_member(self, chat_id: UUID, user_id: UUID) -> MemberRecord | None:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                stmt = select(ChatMemberModel).where(
                    ChatMemberModel.chat_id == chat_id,
                    ChatMemberModel.user_id == user_id,
                )
                row = await session.scalar(stmt)
                return row.to_domain() if row is not None else None

    async def list_members(self, chat_id: UUID) -> list[MemberRecord]:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                return await _list_chat_members(session, chat_id)

    async def update_last_read(self, chat_id: UUID, user_id: UUID, last_read_at: datetime) -> bool:
        with _translate_db_unavailable():
            async with self._session_factory() as session:
                async with session.begin():
                    stmt = (
                        update(ChatMemberModel)
                        .where(
                            ChatMemberModel.chat_id == chat_id,
                            ChatMemberModel.user_id == user_id,
                        )
                        .values(
                            last_read_at=case(
                                (ChatMemberModel.last_read_at.is_(None), last_read_at),
                                (ChatMemberModel.last_read_at < last_read_at, last_read_at),
                                else_=ChatMemberModel.last_read_at,
                            )
                        )
                    )
                    result = await session.execute(stmt)
                    return (result.rowcount or 0) > 0
