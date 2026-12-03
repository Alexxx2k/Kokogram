import json
from typing import Literal

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from kokogram_shared import AppError, ErrorCode, UrlSigner
from pydantic import ValidationError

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


def _pydantic_to_app_error(exc: ValidationError) -> AppError:
    details = [
        {
            "field": ".".join(str(p) for p in err["loc"]) or None,
            "reason": err["type"],
        }
        for err in exc.errors()
    ]
    return AppError(ErrorCode.VALIDATION_ERROR, details=details)


@router.post("/chats/{chat_id}/messages", response_model=MessageDTO, status_code=201)
async def send_message(
    chat_id: str,
    http_request: Request,
    user_id: str = Header(..., alias="X-User-Id"),
    service: MessageService = Depends(get_message_service),
) -> MessageDTO:
    content_type = http_request.headers.get("content-type", "").lower()

    if content_type.startswith("multipart/form-data"):
        form = await http_request.form()
        file_field = form.get("file")
        file_bytes: bytes | None = None
        file_name: str | None = None
        file_content_type: str | None = None
        if file_field is not None and hasattr(file_field, "read"):
            file_bytes = await file_field.read()
            file_name = getattr(file_field, "filename", None)
            file_content_type = getattr(file_field, "content_type", None)

        raw_text = form.get("text")
        text = raw_text if isinstance(raw_text, str) else None

        raw_reply_to = form.get("reply_to_id")
        reply_to_id = raw_reply_to if isinstance(raw_reply_to, str) and raw_reply_to else None

        raw_gif_url = form.get("gif_url")
        gif_url = raw_gif_url if isinstance(raw_gif_url, str) and raw_gif_url else None

        parsed_entities = None
        raw_entities = form.get("entities")
        if isinstance(raw_entities, str) and raw_entities:
            try:
                parsed_entities = json.loads(raw_entities)
            except json.JSONDecodeError as exc:
                raise AppError(
                    ErrorCode.VALIDATION_ERROR,
                    details=[{"field": "entities", "reason": "invalid_json"}],
                ) from exc

        try:
            req = SendMessageRequest(
                text=text,
                entities=parsed_entities,
                reply_to_id=reply_to_id,
                gif_url=gif_url,
            )
        except ValidationError as exc:
            raise _pydantic_to_app_error(exc) from exc

        return await service.send_message(
            chat_id,
            user_id,
            req,
            file_bytes=file_bytes,
            file_name=file_name,
            file_content_type=file_content_type,
        )

    try:
        body = await http_request.json()
    except Exception as exc:
        raise AppError(
            ErrorCode.VALIDATION_ERROR,
            details=[{"field": None, "reason": "invalid_json"}],
        ) from exc

    try:
        req = SendMessageRequest.model_validate(body)
    except ValidationError as exc:
        raise _pydantic_to_app_error(exc) from exc

    return await service.send_message(chat_id, user_id, req)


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
) -> MessageDTO:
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
) -> Response:
    if expires and sig:
        extra = {"preview": "true"} if preview else None
        signer.verify(f"/messages/{message_id}/attachment", expires, sig, extra=extra)
    elif user_id:
        await service.get_message_by_id(message_id, user_id)
    else:
        raise AppError(ErrorCode.UNAUTHORIZED)

    content, mime_type = await service.get_attachment_content(message_id, preview)
    return Response(content=content, media_type=mime_type)
