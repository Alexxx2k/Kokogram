from uuid import UUID

from kokogram_shared import IdGenerator

from users.app.ports.chats_client import PersonalChatResult


class InMemoryChatsClient:
    def __init__(self, id_generator: IdGenerator) -> None:
        self._id_generator = id_generator
        self._chats: dict[frozenset[UUID], UUID] = {}

    async def ensure_personal_chat(self, user_a: UUID, user_b: UUID) -> PersonalChatResult:
        pair = frozenset((user_a, user_b))
        chat_id = self._chats.get(pair)
        if chat_id is not None:
            return PersonalChatResult(chat_id=chat_id, created=False)

        chat_id = self._id_generator.new_id()
        self._chats[pair] = chat_id
        return PersonalChatResult(chat_id=chat_id, created=True)
