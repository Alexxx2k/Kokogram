from datetime import datetime
from typing import Protocol
from uuid import UUID

from users.app.models import Session


class SessionRepository(Protocol):
    async def add(self, session: Session) -> Session: ...

    async def get_by_token_hash(self, token_hash: str) -> Session | None: ...

    async def delete_by_token_hash(self, token_hash: str) -> None: ...

    async def delete_expired(self, user_id: UUID, now: datetime) -> None: ...
