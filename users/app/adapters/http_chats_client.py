from uuid import UUID

import httpx
from kokogram_shared import AppError, ErrorCode
from kokogram_shared.logging import get_request_id
from pydantic import BaseModel, StrictBool, ValidationError

from users.app.ports.chats_client import PersonalChatResult


class _PersonalChatResponse(BaseModel):
    chat_id: UUID
    created: StrictBool


class HttpChatsClient:
    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def ensure_personal_chat(self, user_a: UUID, user_b: UUID) -> PersonalChatResult:
        request_id = get_request_id()
        headers = {"X-Request-ID": request_id} if request_id else {}
        try:
            response = await self._client.put(
                "/internal/chats/personal",
                json={"user_a": str(user_a), "user_b": str(user_b)},
                headers=headers,
            )
            response.raise_for_status()
            chat = _PersonalChatResponse.model_validate_json(response.content)
        except (httpx.HTTPError, ValidationError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

        return PersonalChatResult(chat_id=chat.chat_id, created=chat.created)
