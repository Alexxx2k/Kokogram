import json
from typing import Literal

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    Query,
    Response,
    UploadFile,
)
from kokogram_shared import AppError, ErrorCode, UrlSigner

from messages.app.api.dependencies import get_message_service, get_url_signer
from messages.app.config import settings
from messages.app.models import (
    EditMessageRequest,
    MessageDTO,
    MessageListResponse,
    SendMessageRequest,
)
from messages.app.services.message_service import MessageService

router = APIRouter()


@router.post("/chats/{chat_id}/messages", response_model=MessageDTO, status_code=201)
async def send_message(
    chat_id: str,
    request: SendMessageRequest,
    user_id: str = Header(..., alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
) -> MessageDTO:
    return await service.send_message(chat_id, user_id, request)


@router.post("/chats/{chat_id}/messages/upload", response_model=MessageDTO, status_code=201)
async def send_message_with_file(
    chat_id: str,
    user_id: str = Header(..., alias="X-User-Id"),
    file: UploadFile = File(...),
    text: str | None = Form(None),
    reply_to_id: str | None = Form(None),
    entities: str | None = Form(None),
    service: MessageService = Depends(get_message_service),
) -> MessageDTO:
    parsed_entities = None
    if entities:
        try:
            parsed_entities = json.loads(entities)
        except json.JSONDecodeError:
            raise AppError(
                ErrorCode.VALIDATION_ERROR,
                details=[{"field": "entities", "reason": "invalid_json"}],
            )

    request = SendMessageRequest(
        text=text,
        entities=parsed_entities,
        reply_to_id=reply_to_id,
    )

    file_bytes = await file.read()
    return await service.send_message(
        chat_id,
        user_id,
        request,
        file_bytes=file_bytes,
        file_name=file.filename,
        file_content_type=file.content_type,
    )


@router.get("/chats/{chat_id}/messages", response_model=MessageListResponse)
async def get_history(
    chat_id: str,
    user_id: str = Header(..., alias="X-User-Id"),
    limit: int = Query(settings.DEFAULT_PAGE_LIMIT, ge=1, le=settings.MAX_PAGE_LIMIT),
    before: str | None = Query(None),
    service: MessageService = Depends(get_message_service),
) -> MessageListResponse:
    items, next_cursor = await service.get_history(chat_id, user_id, limit, before)
    return MessageListResponse(items=items, next_cursor=next_cursor)


@router.patch("/messages/{message_id}", response_model=MessageDTO)
async def edit_message(
    message_id: str,
    request: EditMessageRequest,
    user_id: str = Header(..., alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
) -> MessageDTO:
    return await service.edit_message(message_id, user_id, request)


@router.delete("/messages/{message_id}", status_code=204)
async def delete_message(
    message_id: str,
    user_id: str = Header(..., alias="X-User-Id"),
    scope: Literal["all", "me"] = Query(...),
    service: MessageService = Depends(get_message_service),
) -> None:
    await service.delete_message(message_id, user_id, scope)


@router.post("/chats/{chat_id}/read", status_code=204)
async def mark_read(
    chat_id: str,
    user_id: str = Header(..., alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
) -> None:
    await service.mark_read(chat_id, user_id)


@router.get("/messages/{message_id}", response_model=MessageDTO)
async def get_message(
    message_id: str,
    user_id: str = Header(..., alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
):
    return await service.get_message_by_id(message_id, user_id)


@router.get("/messages/{message_id}/attachment")
async def get_attachment(
    message_id: str,
    preview: bool = Query(False),
    expires: str | None = Query(None),
    sig: str | None = Query(None),
    user_id: str | None = Header(None, alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
    signer: UrlSigner = Depends(get_url_signer),
):
    if expires and sig:
        extra = {"preview": "true"} if preview else None
        signer.verify(f"/messages/{message_id}/attachment", expires, sig, extra=extra)
    elif user_id:
        await service.get_message_by_id(message_id, user_id)
    else:
        raise AppError(ErrorCode.UNAUTHORIZED)

    content, mime_type = await service.get_attachment_content(message_id, preview)
    return Response(content=content, media_type=mime_type)
