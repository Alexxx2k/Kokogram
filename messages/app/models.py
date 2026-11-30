from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


class MemberDTO(BaseModel):
    user_id: str
    role: str
    last_read_at: datetime | None = None


class MembershipDTO(BaseModel):
    is_member: bool
    chat_type: str
    members: list[MemberDTO] = []


class EntityDTO(BaseModel):
    type: Literal["bold", "italic", "strike"]
    offset: int = Field(ge=0)
    length: int = Field(gt=0)


class SendMessageRequest(BaseModel):
    text: str | None = None
    entities: list[EntityDTO] | None = None
    reply_to_id: str | None = None


class EditMessageRequest(BaseModel):
    text: str | None = None
    entities: list[EntityDTO] | None = None


class ReplyToDTO(BaseModel):
    message_id: str | None = None
    sender_id: str | None = None
    text_preview: str | None = None
    deleted: bool = False


class MessageDTO(BaseModel):
    id: str
    chat_id: str
    sender_id: str
    text: str | None
    entities: list[EntityDTO] = []
    reply_to: ReplyToDTO | None = None
    attachment: Any | None = None
    status: str | None = None
    created_at: datetime
    edited_at: datetime | None = None

    # Внутренние поля, скрытые от клиента и брокера
    is_reply: bool = Field(default=False, exclude=True)
    reply_to_id: str | None = Field(default=None, exclude=True)


class MessageListResponse(BaseModel):
    items: list[MessageDTO]
    next_cursor: str | None = None
