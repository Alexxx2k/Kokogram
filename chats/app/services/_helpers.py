from uuid import UUID

from kokogram_shared.url_signer import UrlSigner

from chats.app.domain import ChatRecord, ChatType, ChatView, MemberRole, UserProfile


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
