from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Body, Depends, Response, status

from chats.app.api.dependencies import get_chat_query_service, get_chat_service
from chats.app.api.schemas import (
    InternalMembershipResponse,
    InternalPersonalChatRequest,
    InternalPersonalChatResponse,
    InternalUpdateLastReadRequest,
)
from chats.app.services.chat_query_service import ChatQueryService
from chats.app.services.chat_service import ChatService

router = APIRouter(prefix="/internal/chats", tags=["internal"])


@router.put("/personal", response_model=InternalPersonalChatResponse)
async def put_personal_chat(
    payload: InternalPersonalChatRequest,
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
) -> InternalPersonalChatResponse:
    result = await chat_service.open_or_create_personal_internal(
        user_a=payload.user_a,
        user_b=payload.user_b,
    )
    return InternalPersonalChatResponse(chat_id=result.chat_id, created=result.created)


@router.get("/{chat_id}/membership/{user_id}", response_model=InternalMembershipResponse)
async def get_membership(
    chat_id: UUID,
    user_id: UUID,
    query_service: Annotated[ChatQueryService, Depends(get_chat_query_service)],
) -> InternalMembershipResponse:
    info = await query_service.get_membership(chat_id=chat_id, user_id=user_id)
    return InternalMembershipResponse.from_domain(info)


@router.put("/{chat_id}/members/{user_id}/last-read", status_code=status.HTTP_204_NO_CONTENT)
async def update_last_read(
    chat_id: UUID,
    user_id: UUID,
    chat_service: Annotated[ChatService, Depends(get_chat_service)],
    payload: Annotated[InternalUpdateLastReadRequest | None, Body()] = None,
) -> Response:
    await chat_service.update_last_read(
        chat_id=chat_id,
        user_id=user_id,
        last_read_at=payload.last_read_at if payload is not None else None,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
