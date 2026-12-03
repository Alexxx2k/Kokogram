from datetime import datetime
from uuid import UUID

from sqlalchemy import DateTime, ForeignKey, String, Uuid
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from chats.app.domain import ChatRecord, ChatType, MemberRecord, MemberRole


class Base(DeclarativeBase):
    pass


class ChatModel(Base):
    __tablename__ = "chats"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    type: Mapped[str] = mapped_column(String(8), nullable=False)
    title: Mapped[str | None] = mapped_column(String(20), nullable=True)
    avatar_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    direct_key: Mapped[str | None] = mapped_column(String(73), nullable=True, unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    def to_domain(self) -> ChatRecord:
        return ChatRecord(
            id=self.id,
            type=ChatType(self.type),
            title=self.title,
            avatar_key=self.avatar_key,
            direct_key=self.direct_key,
            created_at=self.created_at,
        )


class ChatMemberModel(Base):
    __tablename__ = "chat_members"

    chat_id: Mapped[UUID] = mapped_column(
        Uuid,
        ForeignKey("chats.id", ondelete="CASCADE"),
        primary_key=True,
    )
    user_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    role: Mapped[str] = mapped_column(String(6), nullable=False)
    joined_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    def to_domain(self) -> MemberRecord:
        return MemberRecord(
            chat_id=self.chat_id,
            user_id=self.user_id,
            role=MemberRole(self.role),
            joined_at=self.joined_at,
            last_read_at=self.last_read_at,
        )
