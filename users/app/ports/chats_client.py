from dataclasses import dataclass
from typing import Protocol
from uuid import UUID


@dataclass(frozen=True)
class PersonalChatResult:
    chat_id: UUID
    created: bool


class ChatsClient(Protocol):
    async def ensure_personal_chat(self, user_a: UUID, user_b: UUID) -> PersonalChatResult: ...
