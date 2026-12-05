from uuid import UUID

from kokogram_shared import AppError, Clock, ErrorCode, ValidationReason

from users.app.models import User
from users.app.ports.block_repository import BlockRepository
from users.app.ports.user_repository import UserRepository


class BlockService:
    def __init__(self, blocks: BlockRepository, users: UserRepository, clock: Clock) -> None:
        self._blocks = blocks
        self._users = users
        self._clock = clock

    async def list_blocked(self, blocker_id: UUID) -> list[User]:
        blocked_ids = await self._blocks.list_blocked_ids(blocker_id)
        return await self._users.get_by_ids(blocked_ids)

    async def block(self, blocker_id: UUID, blocked_id: UUID) -> None:
        if blocker_id == blocked_id:
            raise AppError.validation(ValidationReason.SELF_TARGET, field="user_id")
        if await self._users.get_by_id(blocked_id) is None:
            raise AppError(ErrorCode.NOT_FOUND)
        await self._blocks.add(blocker_id, blocked_id, self._clock.now())

    async def unblock(self, blocker_id: UUID, blocked_id: UUID) -> None:
        if not await self._blocks.delete(blocker_id, blocked_id):
            raise AppError(ErrorCode.NOT_FOUND)

    async def is_blocked(self, user_a: UUID, user_b: UUID) -> bool:
        return await self._blocks.exists_between(user_a, user_b)

    async def get_block_status(self, current_user_id: UUID, target_user_id: UUID) -> bool:
        if await self._users.get_by_id(target_user_id) is None:
            raise AppError(ErrorCode.NOT_FOUND)
        return await self._blocks.exists_between(current_user_id, target_user_id)
