from uuid import UUID

from kokogram_shared.clock import Clock
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.ids import IdGenerator

from chats.app.domain import (
    ChatMember,
    MemberRecord,
    MemberRole,
    OwnerCandidate,
    UserProfile,
)
from chats.app.ports.avatar_storage import AvatarStorage
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.event_publisher import EventPublisher
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services._helpers import (
    delete_group_avatar_best_effort,
    fetch_profiles_batched,
    require_group_chat,
)
from chats.app.services.chat_events import ChatEvents
from chats.app.services.role_policy import RolePolicy


def _require_target(member: MemberRecord | None) -> MemberRecord:
    if member is None:
        raise AppError(ErrorCode.NOT_FOUND)
    return member


def _role(member: MemberRecord | None) -> MemberRole | None:
    return member.role if member is not None else None


class MembershipService:
    def __init__(
        self,
        chat_repo: ChatRepository,
        member_repo: MemberRepository,
        users_client: UsersClient,
        event_publisher: EventPublisher,
        clock: Clock,
        id_generator: IdGenerator,
        avatar_storage: AvatarStorage | None = None,
    ) -> None:
        self._chat_repo = chat_repo
        self._member_repo = member_repo
        self._users_client = users_client
        self._clock = clock
        self._events = ChatEvents(event_publisher, clock, id_generator)
        self._avatar_storage = avatar_storage

    async def list_members(self, current_user_id: UUID, chat_id: UUID) -> list[ChatMember]:
        if await self._chat_repo.get_by_id(chat_id) is None:
            raise AppError(ErrorCode.NOT_FOUND)

        members = await self._member_repo.list_members(chat_id)
        user_ids = [member.user_id for member in members]
        if current_user_id not in user_ids:
            raise AppError(ErrorCode.NOT_MEMBER)

        profiles = await fetch_profiles_batched(self._users_client, user_ids)
        if any(user_id not in profiles for user_id in user_ids):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
        return [
            ChatMember(user=profiles[m.user_id], role=m.role, joined_at=m.joined_at)
            for m in members
        ]

    async def add_member(
        self, current_user_id: UUID, chat_id: UUID, target_user_id: UUID
    ) -> ChatMember:
        require_group_chat(await self._chat_repo.get_by_id(chat_id))
        if await self._member_repo.get_member(chat_id, current_user_id) is None:
            raise AppError(ErrorCode.NOT_MEMBER)
        if await self._member_repo.get_member(chat_id, target_user_id) is not None:
            raise AppError(ErrorCode.ALREADY_MEMBER)

        contact = await self._users_client.check_contact(
            owner_id=current_user_id, user_id=target_user_id
        )
        if not contact.user_exists:
            raise AppError(ErrorCode.NOT_FOUND)
        if not contact.is_contact:
            raise AppError(ErrorCode.NOT_A_CONTACT)
        profile = await self._get_profile(target_user_id)

        async with self._chat_repo.lock_chat(chat_id) as membership:
            members = await membership.list_members()
            recipient_ids = [member.user_id for member in members]
            if current_user_id not in recipient_ids:
                raise AppError(ErrorCode.NOT_MEMBER)
            if target_user_id in recipient_ids:
                raise AppError(ErrorCode.ALREADY_MEMBER)

            added = await membership.add_member(
                MemberRecord(
                    chat_id=chat_id,
                    user_id=target_user_id,
                    role=MemberRole.MEMBER,
                    joined_at=self._clock.now(),
                )
            )
            recipient_ids.append(target_user_id)

        await self._events.publish(
            "chat.member_added", chat_id, recipient_ids, user_id=str(target_user_id)
        )
        return ChatMember(user=profile, role=added.role, joined_at=added.joined_at)

    async def change_member_role(
        self, current_user_id: UUID, chat_id: UUID, target_user_id: UUID, new_role: MemberRole
    ) -> ChatMember:
        require_group_chat(await self._chat_repo.get_by_id(chat_id))
        actor_role = _role(await self._member_repo.get_member(chat_id, current_user_id))
        if actor_role != MemberRole.OWNER:
            raise AppError(ErrorCode.FORBIDDEN)
        target = _require_target(await self._member_repo.get_member(chat_id, target_user_id))
        RolePolicy.require_change_role(actor_role, target.role, new_role)
        profile = await self._get_profile(target_user_id)

        async with self._chat_repo.lock_chat(chat_id) as membership:
            members = {member.user_id: member for member in await membership.list_members()}
            actor_role = _role(members.get(current_user_id))
            if actor_role != MemberRole.OWNER:
                raise AppError(ErrorCode.FORBIDDEN)
            target = _require_target(members.get(target_user_id))
            RolePolicy.require_change_role(actor_role, target.role, new_role)
            if target.role == new_role:
                return ChatMember(user=profile, role=target.role, joined_at=target.joined_at)
            updated = await membership.update_role(target_user_id, new_role)

        await self._events.publish(
            "chat.role_changed",
            chat_id,
            members,
            user_id=str(target_user_id),
            role=str(updated.role),
        )
        return ChatMember(user=profile, role=updated.role, joined_at=updated.joined_at)

    async def remove_member(
        self, current_user_id: UUID, chat_id: UUID, target_user_id: UUID
    ) -> None:
        async with self._chat_repo.lock_chat(chat_id) as membership:
            require_group_chat(membership.chat)
            members = {member.user_id: member for member in await membership.list_members()}
            actor_role = _role(members.get(current_user_id))
            if actor_role not in (MemberRole.OWNER, MemberRole.ADMIN):
                raise AppError(ErrorCode.FORBIDDEN)
            target = _require_target(members.get(target_user_id))
            RolePolicy.require_remove_member(actor_role, target.role)
            await membership.remove_member(target_user_id)

        await self._events.publish(
            "chat.member_removed", chat_id, members, user_id=str(target_user_id)
        )

    async def leave_group(self, current_user_id: UUID, chat_id: UUID) -> None:
        profiles: dict[UUID, UserProfile | None] = {}
        avatar_key = None
        new_owner_id = None

        while True:
            async with self._chat_repo.lock_chat(chat_id) as membership:
                require_group_chat(membership.chat)
                members = {member.user_id: member for member in await membership.list_members()}
                leaver = members.get(current_user_id)
                if leaver is None:
                    raise AppError(ErrorCode.NOT_MEMBER)

                remaining = [
                    member for member in members.values() if member.user_id != current_user_id
                ]
                if not remaining:
                    avatar_key = membership.chat.avatar_key
                    await membership.delete_chat()
                    break
                if leaver.role != MemberRole.OWNER:
                    await membership.remove_member(current_user_id)
                    break

                candidates = [m for m in remaining if m.role == MemberRole.ADMIN] or remaining
                missing_ids = [m.user_id for m in candidates if m.user_id not in profiles]
                if not missing_ids:
                    new_owner_id = self._select_successor(candidates, profiles)
                    await membership.remove_member(current_user_id)
                    await membership.update_role(new_owner_id, MemberRole.OWNER)
                    break

            # запрашиваем профили без блокировки, потом снова проверяем состав группы
            fetched = await fetch_profiles_batched(self._users_client, missing_ids)
            profiles.update((user_id, fetched.get(user_id)) for user_id in missing_ids)

        if not remaining:
            await self._events.publish("chat.deleted", chat_id, [current_user_id])
            await delete_group_avatar_best_effort(self._avatar_storage, avatar_key)
            return

        await self._events.publish(
            "chat.member_removed", chat_id, members, user_id=str(current_user_id)
        )
        if new_owner_id is not None:
            await self._events.publish(
                "chat.role_changed",
                chat_id,
                (member.user_id for member in remaining),
                user_id=str(new_owner_id),
                role=str(MemberRole.OWNER),
            )

    @staticmethod
    def _select_successor(
        members: list[MemberRecord], profiles: dict[UUID, UserProfile | None]
    ) -> UUID:
        candidates: list[OwnerCandidate] = []
        for member in members:
            profile = profiles.get(member.user_id)
            if profile is None:
                raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
            candidates.append(OwnerCandidate(member.user_id, member.role, profile.username))
        successor = RolePolicy.select_new_owner(candidates)
        if successor is None:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
        return successor

    async def _get_profile(self, user_id: UUID) -> UserProfile:
        profiles = await self._users_client.get_users([user_id])
        profile = profiles.get(user_id)
        if profile is None:
            raise AppError(ErrorCode.NOT_FOUND)
        return profile
