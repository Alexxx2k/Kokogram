import logging
from datetime import UTC, datetime
from uuid import UUID

from kokogram_shared.clock import Clock
from kokogram_shared.errors import AppError, ErrorCode, ValidationReason
from kokogram_shared.ids import IdGenerator
from kokogram_shared.url_signer import UrlSigner

from chats.app.config import DEFAULT_AVATAR_MAX_BYTES
from chats.app.domain import (
    ChatRecord,
    ChatType,
    ChatView,
    InternalPersonalChatResult,
    MemberRecord,
    MemberRole,
    PersonalChatCreateResult,
)
from chats.app.ports.avatar_storage import AvatarFile, AvatarInspector, AvatarStorage
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.event_publisher import EventPublisher
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services._helpers import build_chat_view, make_direct_key
from chats.app.services.chat_events import ChatEvents
from chats.app.services.role_policy import RolePolicy

logger = logging.getLogger(__name__)


def _require_group_avatar_editor(
    chat: ChatRecord | None, member: MemberRecord | None
) -> MemberRole:
    if chat is None:
        raise AppError(ErrorCode.NOT_FOUND)
    if chat.type != ChatType.GROUP or member is None:
        raise AppError(ErrorCode.FORBIDDEN)
    RolePolicy.require_edit_group(member.role)
    return member.role


class ChatService:
    def __init__(
        self,
        chat_repo: ChatRepository,
        member_repo: MemberRepository,
        users_client: UsersClient,
        event_publisher: EventPublisher,
        clock: Clock,
        id_generator: IdGenerator,
        url_signer: UrlSigner | None = None,
        avatar_storage: AvatarStorage | None = None,
        avatar_inspector: AvatarInspector | None = None,
        avatar_max_bytes: int = DEFAULT_AVATAR_MAX_BYTES,
    ) -> None:
        self._chat_repo = chat_repo
        self._member_repo = member_repo
        self._users_client = users_client
        self._events = ChatEvents(event_publisher, clock, id_generator)
        self._clock = clock
        self._id_generator = id_generator
        self._url_signer = url_signer
        self._avatar_storage = avatar_storage
        self._avatar_inspector = avatar_inspector
        self._avatar_max_bytes = avatar_max_bytes

    async def open_or_create_personal_chat(
        self,
        current_user_id: UUID,
        target_user_id: UUID,
    ) -> PersonalChatCreateResult:
        if current_user_id == target_user_id:
            raise AppError.validation(ValidationReason.SELF_TARGET, field="user_id")

        profiles = await self._users_client.get_users([target_user_id])
        peer = profiles.get(target_user_id)
        if peer is None:
            raise AppError(ErrorCode.NOT_FOUND)

        chat, created = await self._create_personal_record(current_user_id, target_user_id)
        if created:
            await self._events.publish(
                "chat.created",
                chat_id=chat.id,
                recipient_ids=[current_user_id, target_user_id],
            )

        return PersonalChatCreateResult(
            chat=build_chat_view(
                chat=chat,
                my_role=MemberRole.MEMBER,
                peer=peer,
                url_signer=self._url_signer,
            ),
            created=created,
        )

    async def open_or_create_personal_internal(
        self,
        user_a: UUID,
        user_b: UUID,
    ) -> InternalPersonalChatResult:
        if user_a == user_b:
            raise AppError.validation(ValidationReason.SELF_TARGET, field="user_b")

        chat, created = await self._create_personal_record(user_a, user_b)
        if created:
            await self._events.publish(
                "chat.created",
                chat_id=chat.id,
                recipient_ids=[user_a, user_b],
            )

        return InternalPersonalChatResult(chat_id=chat.id, created=created)

    async def create_group_chat(self, creator_id: UUID, title: str) -> ChatView:
        clean_title = RolePolicy.validate_title(title)
        now = self._clock.now()
        chat_id = self._id_generator.new_id()

        chat = ChatRecord(
            id=chat_id,
            type=ChatType.GROUP,
            title=clean_title,
            avatar_key=None,
            direct_key=None,
            created_at=now,
        )
        owner = MemberRecord(
            chat_id=chat_id,
            user_id=creator_id,
            role=MemberRole.OWNER,
            joined_at=now,
        )
        saved = await self._chat_repo.create_group(chat, owner)
        await self._events.publish(
            "chat.created",
            chat_id=saved.id,
            recipient_ids=[creator_id],
        )
        return build_chat_view(
            chat=saved,
            my_role=MemberRole.OWNER,
            url_signer=self._url_signer,
        )

    async def update_group_title(
        self,
        current_user_id: UUID,
        chat_id: UUID,
        title: str,
    ) -> ChatView:
        chat = await self._chat_repo.get_by_id(chat_id)
        if chat is None:
            raise AppError(ErrorCode.NOT_FOUND)
        if chat.type != ChatType.GROUP:
            raise AppError(ErrorCode.FORBIDDEN)

        member = await self._member_repo.get_member(chat_id, current_user_id)
        RolePolicy.require_edit_group(member.role if member is not None else None)
        if member is None:
            raise AppError(ErrorCode.FORBIDDEN)

        clean_title = RolePolicy.validate_title(title)
        updated = await self._chat_repo.update_title(chat_id, clean_title)
        if updated is None:
            raise AppError(ErrorCode.NOT_FOUND)

        members = await self._member_repo.list_members(chat_id)
        await self._events.publish(
            "chat.updated",
            chat_id=chat_id,
            recipient_ids=[m.user_id for m in members],
        )
        return build_chat_view(
            chat=updated,
            my_role=member.role,
            url_signer=self._url_signer,
        )

    async def delete_group_chat(self, current_user_id: UUID, chat_id: UUID) -> None:
        async with self._chat_repo.lock_chat(chat_id) as membership:
            if membership.chat.type != ChatType.GROUP:
                raise AppError(ErrorCode.FORBIDDEN)
            members = await membership.list_members()
            role = next(
                (member.role for member in members if member.user_id == current_user_id), None
            )
            RolePolicy.require_delete_group(role)
            avatar_key = membership.chat.avatar_key
            await membership.delete_chat()

        await self._events.publish(
            "chat.deleted",
            chat_id=chat_id,
            recipient_ids=[member.user_id for member in members],
        )
        await self._delete_avatar_best_effort(avatar_key)

    async def upload_group_avatar(
        self, current_user_id: UUID, chat_id: UUID, data: bytes
    ) -> ChatView:
        chat = await self._chat_repo.get_by_id(chat_id)
        member = await self._member_repo.get_member(chat_id, current_user_id)
        _require_group_avatar_editor(chat, member)
        if len(data) > self._avatar_max_bytes:
            raise AppError(ErrorCode.FILE_TOO_LARGE)

        storage = self._avatar_storage
        inspector = self._avatar_inspector
        if storage is None or inspector is None or self._url_signer is None:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
        content_type = await inspector.content_type(data)
        key = f"avatars/groups/{chat_id}/{self._id_generator.new_id()}"
        try:
            await storage.put(key, AvatarFile(data=data, content_type=content_type))
        except Exception:
            await self._delete_avatar_best_effort(key)
            raise

        try:
            async with self._chat_repo.lock_chat(chat_id) as membership:
                members = await membership.list_members()
                actor = next((item for item in members if item.user_id == current_user_id), None)
                role = _require_group_avatar_editor(membership.chat, actor)
                previous_key = membership.chat.avatar_key
                updated = await membership.update_avatar_key(key)
        except Exception:
            # если связь с бд пропала во время коммита, проверяем, успел ли сохраниться ключ
            await self._delete_unreferenced_avatar(chat_id, key)
            raise

        await self._events.publish("chat.updated", chat_id, (item.user_id for item in members))
        await self._delete_avatar_best_effort(previous_key)
        return build_chat_view(chat=updated, my_role=role, url_signer=self._url_signer)

    async def get_group_avatar(
        self, chat_id: UUID, expires: str | None, sig: str | None
    ) -> AvatarFile:
        if expires is None or sig is None:
            raise AppError(ErrorCode.UNAUTHORIZED)
        if self._url_signer is None or self._avatar_storage is None:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
        self._url_signer.verify(f"/chats/{chat_id}/avatar", expires=expires, sig=sig)

        key = await self._get_group_avatar_key(chat_id)
        try:
            return await self._avatar_storage.get(key)
        except AppError as exc:
            if exc.code != ErrorCode.NOT_FOUND:
                raise
            current_key = await self._get_group_avatar_key(chat_id)
            if current_key == key:
                raise
            return await self._avatar_storage.get(current_key)

    async def _get_group_avatar_key(self, chat_id: UUID) -> str:
        chat = await self._chat_repo.get_by_id(chat_id)
        if chat is None or chat.type != ChatType.GROUP or not chat.avatar_key:
            raise AppError(ErrorCode.NOT_FOUND)
        return chat.avatar_key

    async def _delete_unreferenced_avatar(self, chat_id: UUID, key: str) -> None:
        try:
            chat = await self._chat_repo.get_by_id(chat_id)
        except Exception:
            logger.warning("Не удалось проверить ключ аватара группы %s", chat_id, exc_info=True)
            return
        if chat is None or chat.avatar_key != key:
            await self._delete_avatar_best_effort(key)

    async def _delete_avatar_best_effort(self, key: str | None) -> None:
        if key and self._avatar_storage is not None:
            try:
                await self._avatar_storage.delete(key)
            except Exception:
                logger.warning("Не удалось удалить аватар группы %s", key, exc_info=True)

    async def update_last_read(
        self,
        chat_id: UUID,
        user_id: UUID,
        last_read_at: datetime | None = None,
    ) -> None:
        if last_read_at is not None:
            if last_read_at.tzinfo is None or last_read_at.utcoffset() is None:
                raise AppError(
                    ErrorCode.VALIDATION_ERROR,
                    details=[{"field": "last_read_at", "reason": "timezone_required"}],
                )
            effective_last_read = last_read_at.astimezone(UTC)
        else:
            effective_last_read = self._clock.now()

        chat = await self._chat_repo.get_by_id(chat_id)
        if chat is None:
            raise AppError(ErrorCode.NOT_FOUND)

        updated = await self._member_repo.update_last_read(chat_id, user_id, effective_last_read)
        if not updated:
            raise AppError(ErrorCode.NOT_MEMBER)

    async def _create_personal_record(self, user_a: UUID, user_b: UUID) -> tuple[ChatRecord, bool]:
        now = self._clock.now()
        chat_id = self._id_generator.new_id()
        direct_key = make_direct_key(user_a, user_b)

        chat = ChatRecord(
            id=chat_id,
            type=ChatType.PERSONAL,
            title=None,
            avatar_key=None,
            direct_key=direct_key,
            created_at=now,
        )
        members = (
            MemberRecord(
                chat_id=chat_id,
                user_id=user_a,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
            MemberRecord(
                chat_id=chat_id,
                user_id=user_b,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        )
        return await self._chat_repo.get_or_create_personal(chat, members)
