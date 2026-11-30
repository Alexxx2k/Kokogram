from collections.abc import Sequence
from uuid import UUID

import httpx
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.logging import get_request_id

from chats.app.domain import ContactCheckResult, UserProfile

_USERS_BATCH_SIZE = 100


class HttpUsersClient:
    def __init__(
        self,
        base_url: str,
        client: httpx.AsyncClient | None = None,
        timeout: float = 5.0,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._client = client
        self._timeout = timeout

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        request_id = get_request_id()
        if request_id:
            headers["X-Request-ID"] = request_id
        return headers

    async def get_users(self, user_ids: Sequence[UUID]) -> dict[UUID, UserProfile]:
        unique_ids = list(dict.fromkeys(user_ids))
        if not unique_ids:
            return {}

        client = self._client or httpx.AsyncClient()
        should_close = self._client is None
        headers = self._headers()
        profiles: dict[UUID, UserProfile] = {}

        try:
            for offset in range(0, len(unique_ids), _USERS_BATCH_SIZE):
                batch = unique_ids[offset : offset + _USERS_BATCH_SIZE]
                response = await client.get(
                    f"{self._base_url}/internal/users",
                    params={"ids": ",".join(str(uid) for uid in batch)},
                    headers=headers,
                    timeout=self._timeout,
                )
                if response.status_code != 200:
                    raise AppError(ErrorCode.SERVICE_UNAVAILABLE)

                data = response.json()
                if not isinstance(data, dict):
                    raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
                items = data.get("items", [])
                if not isinstance(items, list):
                    raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
                for item in items:
                    if not isinstance(item, dict):
                        raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
                    username = item.get("username")
                    if not isinstance(username, str):
                        raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
                    uid = UUID(str(item["id"]))
                    profiles[uid] = UserProfile(
                        id=uid,
                        username=username,
                        status=item.get("status"),
                        avatar_url=item.get("avatar_url"),
                    )
            return profiles
        except (httpx.RequestError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
        finally:
            if should_close:
                await client.aclose()

    async def check_contact(self, owner_id: UUID, user_id: UUID) -> ContactCheckResult:
        client = self._client or httpx.AsyncClient()
        should_close = self._client is None
        headers = self._headers()

        try:
            response = await client.get(
                f"{self._base_url}/internal/contacts/check",
                params={"owner_id": str(owner_id), "user_id": str(user_id)},
                headers=headers,
                timeout=self._timeout,
            )
            if response.status_code != 200:
                raise AppError(ErrorCode.SERVICE_UNAVAILABLE)

            data = response.json()
            if not isinstance(data, dict):
                raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
            return ContactCheckResult(
                user_exists=bool(data["user_exists"]),
                is_contact=bool(data["is_contact"]),
            )
        except (httpx.RequestError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
        finally:
            if should_close:
                await client.aclose()
