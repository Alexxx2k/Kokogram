from datetime import datetime
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from users.app.adapters.database import translate_database_errors
from users.app.adapters.tables import blocks


class SqlAlchemyBlockRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_blocked_ids(self, blocker_id: UUID) -> list[UUID]:
        statement = (
            sa.select(blocks.c.blocked_id)
            .where(blocks.c.blocker_id == blocker_id)
            .order_by(blocks.c.created_at, blocks.c.blocked_id)
        )
        with translate_database_errors():
            return list(await self._session.scalars(statement))

    async def exists_between(self, user_a: UUID, user_b: UUID) -> bool:
        pair = sa.tuple_(blocks.c.blocker_id, blocks.c.blocked_id)
        block = sa.select(blocks.c.blocker_id).where(pair.in_([(user_a, user_b), (user_b, user_a)]))
        with translate_database_errors():
            return (await self._session.execute(sa.select(block.exists()))).scalar_one()

    async def add(self, blocker_id: UUID, blocked_id: UUID, created_at: datetime) -> None:
        statement = (
            insert(blocks)
            .values(blocker_id=blocker_id, blocked_id=blocked_id, created_at=created_at)
            .on_conflict_do_nothing(constraint=blocks.primary_key)
        )
        with translate_database_errors():
            await self._session.execute(statement)

    async def delete(self, blocker_id: UUID, blocked_id: UUID) -> bool:
        statement = (
            sa.delete(blocks)
            .where(blocks.c.blocker_id == blocker_id, blocks.c.blocked_id == blocked_id)
            .returning(blocks.c.blocked_id)
        )
        with translate_database_errors():
            result = await self._session.execute(statement)
            return result.scalar_one_or_none() is not None
