from uuid import UUID

from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.url_signer import UrlSigner

from chats.app.domain import ChatRecord, ChatType, ChatView, MembershipInfo, UserProfile
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services._helpers import build_chat_view, extract_peer_id_from_direct_key

USERS_BATCH_LIMIT = 100


class ChatQueryService:
    def __init__(
        self,
        chat_repo: ChatRepository,
        member_repo: MemberRepository,
        users_client: UsersClient,
        url_signer: UrlSigner | None = None,
    ) -> None:
        self._chat_repo = chat_repo
        self._member_repo = member_repo
        self._users_client = users_client
        self._url_signer = url_signer

    async def list_user_chats(self, current_user_id: UUID) -> list[ChatView]:
        entries = await self._chat_repo.list_for_user(current_user_id)
        peer_ids_by_chat: dict[UUID, UUID] = {}
        unique_peer_ids: list[UUID] = []
        seen_peers: set[UUID] = set()

        for chat, _ in entries:
            if chat.type != ChatType.PERSONAL:
                continue
            peer_id = await self._resolve_peer_id(chat, current_user_id)
            if peer_id is not None:
                peer_ids_by_chat[chat.id] = peer_id
                if peer_id not in seen_peers:
                    seen_peers.add(peer_id)
                    unique_peer_ids.append(peer_id)

        profiles = await self._fetch_profiles_batched(unique_peer_ids)

        result: list[ChatView] = []
        for chat, member in entries:
            peer: UserProfile | None = None
            if chat.type == ChatType.PERSONAL:
                peer_id = peer_ids_by_chat.get(chat.id)
                if peer_id is not None:
                    peer = profiles.get(peer_id)
            result.append(
                build_chat_view(
                    chat=chat,
                    my_role=member.role,
                    peer=peer,
                    url_signer=self._url_signer,
                )
            )
        return result

    async def get_chat(self, current_user_id: UUID, chat_id: UUID) -> ChatView:
        chat = await self._chat_repo.get_by_id(chat_id)
        if chat is None:
            raise AppError(ErrorCode.NOT_FOUND)

        member = await self._member_repo.get_member(chat_id, current_user_id)
        if member is None:
            raise AppError(ErrorCode.NOT_MEMBER)

        peer: UserProfile | None = None
        if chat.type == ChatType.PERSONAL:
            peer_id = await self._resolve_peer_id(chat, current_user_id)
            if peer_id is not None:
                profiles = await self._users_client.get_users([peer_id])
                peer = profiles.get(peer_id)

        return build_chat_view(
            chat=chat,
            my_role=member.role,
            peer=peer,
            url_signer=self._url_signer,
        )

    async def get_membership(self, chat_id: UUID, user_id: UUID) -> MembershipInfo:
        chat = await self._chat_repo.get_by_id(chat_id)
        if chat is None:
            return MembershipInfo(is_member=False, chat_type=None, members=[])

        members = await self._member_repo.list_members(chat_id)
        is_member = any(m.user_id == user_id for m in members)
        return MembershipInfo(
            is_member=is_member,
            chat_type=chat.type,
            members=members if is_member else [],
        )

    async def _resolve_peer_id(self, chat: ChatRecord, current_user_id: UUID) -> UUID | None:
        peer_id = extract_peer_id_from_direct_key(chat.direct_key, current_user_id)
        if peer_id is not None:
            return peer_id
        members = await self._member_repo.list_members(chat.id)
        for member in members:
            if member.user_id != current_user_id:
                return member.user_id
        return None

    async def _fetch_profiles_batched(self, user_ids: list[UUID]) -> dict[UUID, UserProfile]:
        if not user_ids:
            return {}
        profiles: dict[UUID, UserProfile] = {}
        for offset in range(0, len(user_ids), USERS_BATCH_LIMIT):
            batch = user_ids[offset : offset + USERS_BATCH_LIMIT]
            profiles.update(await self._users_client.get_users(batch))
        return profiles
