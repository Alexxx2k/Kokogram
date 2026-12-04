import logging
from uuid import UUID

from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.url_signer import UrlSigner

from chats.app.domain import ChatRecord, ChatType, ChatView, MemberRole, UserProfile
from chats.app.ports.avatar_storage import AvatarStorage
from chats.app.ports.users_client import UsersClient

logger = logging.getLogger(__name__)
USERS_BATCH_LIMIT = 100


def require_group_chat(chat: ChatRecord | None) -> None:
    if chat is None:
        raise AppError(ErrorCode.NOT_FOUND)
    if chat.type != ChatType.GROUP:
        raise AppError(ErrorCode.FORBIDDEN)


async def fetch_profiles_batched(
    users_client: UsersClient, user_ids: list[UUID]
) -> dict[UUID, UserProfile]:
    profiles: dict[UUID, UserProfile] = {}
    for offset in range(0, len(user_ids), USERS_BATCH_LIMIT):
        batch = user_ids[offset : offset + USERS_BATCH_LIMIT]
        profiles.update(await users_client.get_users(batch))
    return profiles


async def delete_group_avatar_best_effort(storage: AvatarStorage | None, key: str | None) -> None:
    if key and storage is not None:
        try:
            await storage.delete(key)
        except Exception:
            logger.warning("Не удалось удалить аватар группы %s", key, exc_info=True)


def make_direct_key(user_a: UUID, user_b: UUID) -> str:
    u1, u2 = sorted((str(user_a), str(user_b)))
    return f"{u1}:{u2}"


def extract_peer_id_from_direct_key(direct_key: str | None, current_user_id: UUID) -> UUID | None:
    if not direct_key or ":" not in direct_key:
        return None
    left, right = direct_key.split(":", 1)
    current_str = str(current_user_id)
    if left == current_str:
        try:
            return UUID(right)
        except ValueError:
            return None
    if right == current_str:
        try:
            return UUID(left)
        except ValueError:
            return None
    return None


def build_chat_avatar_url(chat: ChatRecord, url_signer: UrlSigner | None) -> str | None:
    if chat.type != ChatType.GROUP or not chat.avatar_key or url_signer is None:
        return None
    return url_signer.sign(f"/api/v1/chats/{chat.id}/avatar")


def build_chat_view(
    chat: ChatRecord,
    my_role: MemberRole,
    peer: UserProfile | None = None,
    url_signer: UrlSigner | None = None,
) -> ChatView:
    if chat.type == ChatType.PERSONAL:
        return ChatView(
            id=chat.id,
            type=chat.type,
            title=None,
            avatar_url=None,
            peer=peer,
            my_role=my_role,
            created_at=chat.created_at,
        )
    return ChatView(
        id=chat.id,
        type=chat.type,
        title=chat.title,
        avatar_url=build_chat_avatar_url(chat, url_signer),
        peer=None,
        my_role=my_role,
        created_at=chat.created_at,
    )
