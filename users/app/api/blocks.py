from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, status
from kokogram_shared import UrlSigner

from users.app.api.dependencies import get_block_service, get_current_user, get_url_signer
from users.app.api.schemas import BlockCheckResponse, UserResponse, UsersResponse
from users.app.models import User
from users.app.services.blocks import BlockService

router = APIRouter(prefix="/blocks", tags=["blocks"])


@router.get("", response_model=UsersResponse)
async def list_blocks(
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[BlockService, Depends(get_block_service)],
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> UsersResponse:
    blocked_users = await service.list_blocked(user.id)
    return UsersResponse(
        items=[UserResponse.from_user(blocked, signer) for blocked in blocked_users]
    )


@router.get("/status/{user_id}", response_model=BlockCheckResponse)
async def get_block_status(
    user_id: UUID,
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[BlockService, Depends(get_block_service)],
) -> BlockCheckResponse:
    return BlockCheckResponse(blocked=await service.get_block_status(user.id, user_id))


@router.put("/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def block_user(
    user_id: UUID,
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[BlockService, Depends(get_block_service)],
) -> None:
    await service.block(user.id, user_id)


@router.delete("/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def unblock_user(
    user_id: UUID,
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[BlockService, Depends(get_block_service)],
) -> None:
    await service.unblock(user.id, user_id)
