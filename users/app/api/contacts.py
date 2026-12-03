from typing import Annotated

from fastapi import APIRouter, Depends, status
from kokogram_shared import UrlSigner

from users.app.api.dependencies import get_contact_service, get_current_user, get_url_signer
from users.app.api.schemas import AddContactRequest, UserResponse, UsersResponse
from users.app.models import User
from users.app.services.contacts import ContactService

router = APIRouter(prefix="/contacts", tags=["contacts"])


@router.get("", response_model=UsersResponse)
async def list_contacts(
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[ContactService, Depends(get_contact_service)],
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> UsersResponse:
    contacts = await service.list_contacts(user.id)
    return UsersResponse(items=[UserResponse.from_user(contact, signer) for contact in contacts])


@router.post("", status_code=status.HTTP_201_CREATED, response_model=UserResponse)
async def add_contact(
    body: AddContactRequest,
    user: Annotated[User, Depends(get_current_user)],
    service: Annotated[ContactService, Depends(get_contact_service)],
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> UserResponse:
    contact = await service.add(user.id, body.user_id)
    return UserResponse.from_user(contact, signer)
