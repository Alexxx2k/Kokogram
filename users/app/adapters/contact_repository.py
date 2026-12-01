from datetime import datetime
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from users.app.adapters.database import translate_database_errors
from users.app.adapters.tables import contacts


class SqlAlchemyContactRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_contact_ids(self, owner_id: UUID) -> list[UUID]:
        statement = (
            sa.select(contacts.c.contact_id)
            .where(contacts.c.owner_id == owner_id)
            .order_by(contacts.c.created_at, contacts.c.contact_id)
        )
        with translate_database_errors():
            return list(await self._session.scalars(statement))

    async def exists(self, owner_id: UUID, contact_id: UUID) -> bool:
        contact = sa.select(contacts.c.contact_id).where(
            contacts.c.owner_id == owner_id,
            contacts.c.contact_id == contact_id,
        )
        with translate_database_errors():
            return (await self._session.execute(sa.select(contact.exists()))).scalar_one()

    async def count(self, owner_id: UUID) -> int:
        statement = (
            sa.select(sa.func.count()).select_from(contacts).where(contacts.c.owner_id == owner_id)
        )
        with translate_database_errors():
            return (await self._session.execute(statement)).scalar_one()

    async def add(self, owner_id: UUID, contact_id: UUID, created_at: datetime) -> None:
        statement = (
            insert(contacts)
            .values(owner_id=owner_id, contact_id=contact_id, created_at=created_at)
            .on_conflict_do_nothing(constraint=contacts.primary_key)
        )
        with translate_database_errors():
            await self._session.execute(statement)
