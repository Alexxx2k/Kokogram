from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel

from chats.app.domain import ChatMember, ChatType, ChatView, MemberRole, MembershipInfo, UserProfile


class UserResponse(BaseModel):
    id: UUID
    username: str
    status: str | None = None
    avatar_url: str | None = None

    @classmethod
    def from_domain(cls, profile: UserProfile) -> "UserResponse":
        return cls(
            id=profile.id,
            username=profile.username,
            status=profile.status,
            avatar_url=profile.avatar_url,
        )


class ChatResponse(BaseModel):
    id: UUID
    type: ChatType
    title: str | None = None
    avatar_url: str | None = None
    peer: UserResponse | None = None
    my_role: MemberRole
    created_at: datetime

    @classmethod
    def from_domain(cls, view: ChatView) -> "ChatResponse":
        return cls(
            id=view.id,
            type=view.type,
            title=view.title,
            avatar_url=view.avatar_url,
            peer=UserResponse.from_domain(view.peer) if view.peer is not None else None,
            my_role=view.my_role,
            created_at=view.created_at,
        )


class ChatListResponse(BaseModel):
    items: list[ChatResponse]


class ChatMemberResponse(BaseModel):
    user: UserResponse
    role: MemberRole
    joined_at: datetime

    @classmethod
    def from_domain(cls, member: ChatMember) -> "ChatMemberResponse":
        return cls(
            user=UserResponse.from_domain(member.user), role=member.role, joined_at=member.joined_at
        )


class ChatMemberListResponse(BaseModel):
    items: list[ChatMemberResponse]


class AddChatMemberRequest(BaseModel):
    user_id: UUID


class ChangeChatMemberRoleRequest(BaseModel):
    role: Literal["admin", "member"]


class CreatePersonalChatRequest(BaseModel):
    user_id: UUID


class CreateGroupChatRequest(BaseModel):
    title: str


class UpdateGroupChatRequest(BaseModel):
    title: str


class InternalPersonalChatRequest(BaseModel):
    user_a: UUID
    user_b: UUID


class InternalUpdateLastReadRequest(BaseModel):
    last_read_at: AwareDatetime | None = None


class InternalPersonalChatResponse(BaseModel):
    chat_id: UUID
    created: bool


class InternalMembershipMember(BaseModel):
    user_id: UUID
    role: MemberRole
    last_read_at: datetime | None = None


class InternalMembershipResponse(BaseModel):
    is_member: bool
    chat_type: ChatType | None = None
    members: list[InternalMembershipMember]

    @classmethod
    def from_domain(cls, info: MembershipInfo) -> "InternalMembershipResponse":
        return cls(
            is_member=info.is_member,
            chat_type=info.chat_type,
            members=[
                InternalMembershipMember(
                    user_id=m.user_id,
                    role=m.role,
                    last_read_at=m.last_read_at,
                )
                for m in info.members
            ],
        )
