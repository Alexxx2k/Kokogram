from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from kokogram_shared import UrlSigner

from users.app.api.dependencies import (
    get_block_service,
    get_contact_service,
    get_profile_service,
    get_session_service,
    get_url_signer,
)
from users.app.api.schemas import (
    BlockCheckResponse,
    ContactCheckResponse,
    UserIdsQuery,
    UserResponse,
    UsersResponse,
    VerifySessionRequest,
    VerifySessionResponse,
)
from users.app.services.blocks import BlockService
from users.app.services.contacts import ContactService
from users.app.services.profile import ProfileService
from users.app.services.sessions import SessionService

router = APIRouter(prefix="/internal", tags=["internal"])


@router.post("/sessions/verify", response_model=VerifySessionResponse)
async def verify_session(
    body: VerifySessionRequest,
    service: Annotated[SessionService, Depends(get_session_service)],
) -> VerifySessionResponse:
    token = body.token.get_secret_value() if body.token is not None else None
    return VerifySessionResponse(user_id=await service.verify(token))


@router.get("/users", response_model=UsersResponse)
async def get_users(
    query: Annotated[UserIdsQuery, Query()],
    service: Annotated[ProfileService, Depends(get_profile_service)],
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> UsersResponse:
    users = await service.get_many(query.ids)
    return UsersResponse(items=[UserResponse.from_user(user, signer) for user in users])


@router.get("/blocks/check", response_model=BlockCheckResponse)
async def check_block(
    user_a: UUID,
    user_b: UUID,
    service: Annotated[BlockService, Depends(get_block_service)],
) -> BlockCheckResponse:
    return BlockCheckResponse(blocked=await service.is_blocked(user_a, user_b))


@router.get("/contacts/check", response_model=ContactCheckResponse)
async def check_contact(
    owner_id: UUID,
    user_id: UUID,
    service: Annotated[ContactService, Depends(get_contact_service)],
) -> ContactCheckResponse:
    user_exists, is_contact = await service.check(owner_id, user_id)
    return ContactCheckResponse(user_exists=user_exists, is_contact=is_contact)
