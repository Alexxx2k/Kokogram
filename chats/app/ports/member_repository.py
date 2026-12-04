from datetime import datetime
from typing import Protocol
from uuid import UUID

from chats.app.domain import ChatRecord, MemberRecord, MemberRole


class ChatMembership(Protocol):
    @property
    def chat(self) -> ChatRecord: ...

    async def list_members(self) -> list[MemberRecord]: ...

    async def add_member(self, member: MemberRecord) -> MemberRecord: ...

    async def update_role(self, user_id: UUID, role: MemberRole) -> MemberRecord: ...

    async def remove_member(self, user_id: UUID) -> None: ...

    async def delete_chat(self) -> None: ...


class MemberRepository(Protocol):
    async def get_member(self, chat_id: UUID, user_id: UUID) -> MemberRecord | None: ...

    async def list_members(self, chat_id: UUID) -> list[MemberRecord]: ...

    async def update_last_read(
        self, chat_id: UUID, user_id: UUID, last_read_at: datetime
    ) -> bool: ...
