from datetime import UTC, datetime
from uuid import UUID

from kokogram_shared.clock import Clock
from kokogram_shared.errors import AppError, ErrorCode, ValidationReason
from kokogram_shared.ids import IdGenerator
from kokogram_shared.url_signer import UrlSigner

from chats.app.domain import (
    ChatRecord,
    ChatType,
    ChatView,
    InternalPersonalChatResult,
    MemberRecord,
    MemberRole,
    PersonalChatCreateResult,
)
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.event_publisher import EventPublisher
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services._helpers import build_chat_view, make_direct_key
from chats.app.services.chat_events import ChatEvents
from chats.app.services.role_policy import RolePolicy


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
    ) -> None:
        self._chat_repo = chat_repo
        self._member_repo = member_repo
        self._users_client = users_client
        self._events = ChatEvents(event_publisher, clock, id_generator)
        self._clock = clock
        self._id_generator = id_generator
        self._url_signer = url_signer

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
            await membership.delete_chat()

        await self._events.publish(
            "chat.deleted",
            chat_id=chat_id,
            recipient_ids=[member.user_id for member in members],
        )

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
