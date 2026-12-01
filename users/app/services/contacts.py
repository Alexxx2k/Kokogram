from uuid import UUID

from kokogram_shared import AppError, Clock, ErrorCode, ValidationReason

from users.app.models import User
from users.app.ports.chats_client import ChatsClient
from users.app.ports.contact_repository import ContactRepository
from users.app.ports.user_repository import UserRepository

_CONTACT_LIMIT = 50


class ContactService:
    def __init__(
        self,
        contacts: ContactRepository,
        users: UserRepository,
        chats: ChatsClient,
        clock: Clock,
    ) -> None:
        self._contacts = contacts
        self._users = users
        self._chats = chats
        self._clock = clock

    async def list_contacts(self, owner_id: UUID) -> list[User]:
        contact_ids = await self._contacts.list_contact_ids(owner_id)
        return await self._users.get_by_ids(contact_ids)

    async def add(self, owner_id: UUID, contact_id: UUID) -> User:
        if owner_id == contact_id:
            raise AppError.validation(ValidationReason.SELF_TARGET, field="user_id")
        contact = await self._users.get_by_id(contact_id)
        if contact is None:
            raise AppError(ErrorCode.NOT_FOUND)

        await self._check_limit(owner_id, contact_id)
        await self._chats.ensure_personal_chat(owner_id, contact_id)

        # повторная проверка и вставка идут под блокировкой владельца в одной транзакции.
        if await self._users.get_by_id_for_update(owner_id) is None:
            raise AppError(ErrorCode.NOT_FOUND)
        await self._check_limit(owner_id, contact_id)
        await self._contacts.add(owner_id, contact_id, self._clock.now())
        return contact

    async def check(self, owner_id: UUID, contact_id: UUID) -> tuple[bool, bool]:
        if await self._users.get_by_id(contact_id) is None:
            return False, False
        return True, await self._contacts.exists(owner_id, contact_id)

    async def _check_limit(self, owner_id: UUID, contact_id: UUID) -> None:
        if await self._contacts.count(owner_id) < _CONTACT_LIMIT:
            return
        if not await self._contacts.exists(owner_id, contact_id):
            raise AppError(ErrorCode.CONTACT_LIMIT_REACHED)
