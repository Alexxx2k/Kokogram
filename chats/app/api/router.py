from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, File, Query, Response, UploadFile, status

from chats.app.api.dependencies import (
    get_chat_query_service,
    get_chat_service,
    get_chats_config,
    get_current_user_id,
    get_membership_service,
)
from chats.app.api.schemas import (
    AddChatMemberRequest,
    ChangeChatMemberRoleRequest,
    ChatListResponse,
    ChatMemberListResponse,
    ChatMemberResponse,
    ChatResponse,
    CreateGroupChatRequest,
    CreatePersonalChatRequest,
    UpdateGroupChatRequest,
)
from chats.app.config import ChatsConfig
from chats.app.domain import MemberRole
from chats.app.services.chat_query_service import ChatQueryService
from chats.app.services.chat_service import ChatService
from chats.app.services.membership_service import MembershipService

router = APIRouter(prefix="/chats", tags=["chats"])


@router.get("", response_model=ChatListResponse)
async def list_chats(
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    query_service: Annotated[ChatQueryService, Depends(get_chat_query_service)],
) -> ChatListResponse:
    items = await query_service.list_user_chats(current_user_id)
    return ChatListResponse(items=[ChatResponse.from_domain(item) for item in items])


@router.post("/personal", response_model=ChatResponse)
async def open_or_create_personal_chat(
    payload: CreatePersonalChatRequest,
    response: Response,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
) -> ChatResponse:
    result = await chat_service.open_or_create_personal_chat(
        current_user_id=current_user_id,
        target_user_id=payload.user_id,
    )
    response.status_code = status.HTTP_201_CREATED if result.created else status.HTTP_200_OK
    return ChatResponse.from_domain(result.chat)


@router.post("/groups", response_model=ChatResponse, status_code=status.HTTP_201_CREATED)
async def create_group_chat(
    payload: CreateGroupChatRequest,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
) -> ChatResponse:
    chat = await chat_service.create_group_chat(
        creator_id=current_user_id,
        title=payload.title,
    )
    return ChatResponse.from_domain(chat)


@router.get("/{chat_id}", response_model=ChatResponse)
async def get_chat(
    chat_id: UUID,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    query_service: Annotated[ChatQueryService, Depends(get_chat_query_service)],
) -> ChatResponse:
    chat = await query_service.get_chat(
        current_user_id=current_user_id,
        chat_id=chat_id,
    )
    return ChatResponse.from_domain(chat)


@router.patch("/{chat_id}", response_model=ChatResponse)
async def update_group_chat(
    chat_id: UUID,
    payload: UpdateGroupChatRequest,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
) -> ChatResponse:
    chat = await chat_service.update_group_title(
        current_user_id=current_user_id,
        chat_id=chat_id,
        title=payload.title,
    )
    return ChatResponse.from_domain(chat)


@router.delete("/{chat_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group_chat(
    chat_id: UUID,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
) -> Response:
    await chat_service.delete_group_chat(
        current_user_id=current_user_id,
        chat_id=chat_id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put("/{chat_id}/avatar", response_model=ChatResponse)
async def upload_group_avatar(
    chat_id: UUID,
    file: Annotated[UploadFile, File()],
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> ChatResponse:
    try:
        data = await file.read(config.avatar_max_bytes + 1)
    finally:
        await file.close()
    return ChatResponse.from_domain(
        await chat_service.upload_group_avatar(current_user_id, chat_id, data)
    )


@router.get("/{chat_id}/avatar")
async def download_group_avatar(
    chat_id: UUID,
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
    expires: Annotated[str | None, Query()] = None,
    sig: Annotated[str | None, Query()] = None,
) -> Response:
    avatar = await chat_service.get_group_avatar(chat_id, expires, sig)
    return Response(
        content=avatar.data,
        media_type=avatar.content_type,
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.get("/{chat_id}/members", response_model=ChatMemberListResponse)
async def list_members(
    chat_id: UUID,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    membership_service: Annotated[MembershipService, Depends(get_membership_service)],
) -> ChatMemberListResponse:
    members = await membership_service.list_members(current_user_id, chat_id)
    return ChatMemberListResponse(items=[ChatMemberResponse.from_domain(m) for m in members])


@router.post(
    "/{chat_id}/members", response_model=ChatMemberResponse, status_code=status.HTTP_201_CREATED
)
async def add_member(
    chat_id: UUID,
    payload: AddChatMemberRequest,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    membership_service: Annotated[MembershipService, Depends(get_membership_service)],
) -> ChatMemberResponse:
    member = await membership_service.add_member(current_user_id, chat_id, payload.user_id)
    return ChatMemberResponse.from_domain(member)


@router.patch("/{chat_id}/members/{user_id}", response_model=ChatMemberResponse)
async def change_member_role(
    chat_id: UUID,
    user_id: UUID,
    payload: ChangeChatMemberRoleRequest,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    membership_service: Annotated[MembershipService, Depends(get_membership_service)],
) -> ChatMemberResponse:
    member = await membership_service.change_member_role(
        current_user_id, chat_id, user_id, MemberRole(payload.role)
    )
    return ChatMemberResponse.from_domain(member)


@router.delete("/{chat_id}/members/me", status_code=status.HTTP_204_NO_CONTENT)
async def leave_group(
    chat_id: UUID,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    membership_service: Annotated[MembershipService, Depends(get_membership_service)],
) -> Response:
    await membership_service.leave_group(current_user_id, chat_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/{chat_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_member(
    chat_id: UUID,
    user_id: UUID,
    current_user_id: Annotated[UUID, Depends(get_current_user_id)],
    membership_service: Annotated[MembershipService, Depends(get_membership_service)],
) -> Response:
    await membership_service.remove_member(current_user_id, chat_id, user_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
