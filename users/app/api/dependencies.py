from collections.abc import AsyncIterator
from datetime import timedelta
from typing import Annotated
from uuid import UUID

from fastapi import Depends, Query, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from kokogram_shared import (
    AppError,
    Clock,
    ErrorCode,
    IdGenerator,
    SecretsTokenGenerator,
    SystemClock,
    TokenGenerator,
    UrlSigner,
    UuidGenerator,
)
from kokogram_shared.logging import set_user_id
from sqlalchemy.ext.asyncio import AsyncSession

from users.app.adapters.avatar_inspector import PillowAvatarInspector
from users.app.adapters.block_repository import SqlAlchemyBlockRepository
from users.app.adapters.contact_repository import SqlAlchemyContactRepository
from users.app.adapters.database import TransactionCallbacks, translate_database_errors
from users.app.adapters.password_hasher import BcryptPasswordHasher
from users.app.adapters.session_repository import SqlAlchemySessionRepository
from users.app.adapters.user_repository import SqlAlchemyUserRepository
from users.app.config import Settings
from users.app.models import User
from users.app.ports.avatar_storage import AvatarInspector, AvatarStorage
from users.app.ports.block_repository import BlockRepository
from users.app.ports.chats_client import ChatsClient
from users.app.ports.contact_repository import ContactRepository
from users.app.ports.password_hasher import PasswordHasher
from users.app.ports.session_repository import SessionRepository
from users.app.ports.transaction_hooks import TransactionHooks
from users.app.ports.user_repository import UserRepository
from users.app.services.auth import AuthService
from users.app.services.avatars import AvatarService
from users.app.services.blocks import BlockService
from users.app.services.contacts import ContactService
from users.app.services.profile import ProfileService
from users.app.services.sessions import SessionService

_bearer = HTTPBearer(auto_error=False)


def get_settings() -> Settings:
    return Settings.from_env()


async def get_database_session(request: Request) -> AsyncIterator[AsyncSession]:
    callbacks = TransactionCallbacks()
    committed = False
    try:
        with translate_database_errors():
            async with request.app.state.database.sessions() as session:
                session.info["transaction_hooks"] = callbacks
                async with session.begin():
                    yield session
                committed = True
    finally:
        await callbacks.finish(committed=committed)


def get_user_repository(
    session: Annotated[AsyncSession, Depends(get_database_session, scope="function")],
) -> UserRepository:
    return SqlAlchemyUserRepository(session)


def get_session_repository(
    session: Annotated[AsyncSession, Depends(get_database_session, scope="function")],
) -> SessionRepository:
    return SqlAlchemySessionRepository(session)


def get_block_repository(
    session: Annotated[AsyncSession, Depends(get_database_session, scope="function")],
) -> BlockRepository:
    return SqlAlchemyBlockRepository(session)


def get_contact_repository(
    session: Annotated[AsyncSession, Depends(get_database_session, scope="function")],
) -> ContactRepository:
    return SqlAlchemyContactRepository(session)


def get_clock() -> Clock:
    return SystemClock()


def get_id_generator() -> IdGenerator:
    return UuidGenerator()


def get_token_generator() -> TokenGenerator:
    return SecretsTokenGenerator()


def get_password_hasher() -> PasswordHasher:
    return BcryptPasswordHasher()


def get_profile_service(
    users: Annotated[UserRepository, Depends(get_user_repository)],
) -> ProfileService:
    return ProfileService(users)


def get_block_service(
    blocks: Annotated[BlockRepository, Depends(get_block_repository)],
    users: Annotated[UserRepository, Depends(get_user_repository)],
    clock: Annotated[Clock, Depends(get_clock)],
) -> BlockService:
    return BlockService(blocks, users, clock)


def get_session_service(
    sessions: Annotated[SessionRepository, Depends(get_session_repository)],
    clock: Annotated[Clock, Depends(get_clock)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    token_generator: Annotated[TokenGenerator, Depends(get_token_generator)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> SessionService:
    return SessionService(
        sessions, clock, id_generator, token_generator, timedelta(days=settings.session_ttl_days)
    )


def get_auth_service(
    users: Annotated[UserRepository, Depends(get_user_repository)],
    password_hasher: Annotated[PasswordHasher, Depends(get_password_hasher)],
    clock: Annotated[Clock, Depends(get_clock)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    sessions: Annotated[SessionService, Depends(get_session_service)],
) -> AuthService:
    return AuthService(users, password_hasher, clock, id_generator, sessions)


def get_bearer_token(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> str:
    if credentials is None or not credentials.credentials.strip():
        raise AppError(ErrorCode.UNAUTHORIZED)
    return credentials.credentials


async def get_current_user(
    token: Annotated[str, Depends(get_bearer_token)],
    sessions: Annotated[SessionService, Depends(get_session_service)],
    users: Annotated[UserRepository, Depends(get_user_repository)],
) -> User:
    user_id = await sessions.verify(token)
    user = await users.get_by_id(user_id)
    if user is None:
        raise AppError(ErrorCode.UNAUTHORIZED)
    set_user_id(str(user.id))
    return user


def get_url_signer(
    settings: Annotated[Settings, Depends(get_settings)],
    clock: Annotated[Clock, Depends(get_clock)],
) -> UrlSigner:
    if not settings.url_signing_secret:
        raise ValueError("Для подписанных ссылок задайте URL_SIGNING_SECRET")
    return UrlSigner(
        secret=settings.url_signing_secret,
        clock=clock,
        ttl=settings.signed_url_ttl_seconds,
    )


def get_avatar_storage(request: Request) -> AvatarStorage:
    return request.app.state.avatar_storage


def get_chats_client(request: Request) -> ChatsClient:
    return request.app.state.chats_client


def get_contact_service(
    contacts: Annotated[ContactRepository, Depends(get_contact_repository)],
    users: Annotated[UserRepository, Depends(get_user_repository)],
    chats: Annotated[ChatsClient, Depends(get_chats_client)],
    clock: Annotated[Clock, Depends(get_clock)],
) -> ContactService:
    return ContactService(contacts, users, chats, clock)


def get_avatar_inspector() -> AvatarInspector:
    return PillowAvatarInspector()


def get_transaction_hooks(
    session: Annotated[AsyncSession, Depends(get_database_session, scope="function")],
) -> TransactionHooks:
    return session.info["transaction_hooks"]


def get_avatar_service(
    users: Annotated[UserRepository, Depends(get_user_repository)],
    storage: Annotated[AvatarStorage, Depends(get_avatar_storage)],
    inspector: Annotated[AvatarInspector, Depends(get_avatar_inspector)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
    hooks: Annotated[TransactionHooks, Depends(get_transaction_hooks)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> AvatarService:
    return AvatarService(
        users, storage, inspector, id_generator, signer, hooks, settings.avatar_max_bytes
    )


def verify_avatar_signature(
    user_id: UUID,
    signer: Annotated[UrlSigner, Depends(get_url_signer)],
    expires: Annotated[str | None, Query()] = None,
    sig: Annotated[str | None, Query()] = None,
) -> None:
    if expires is None or sig is None:
        raise AppError(ErrorCode.UNAUTHORIZED)
    signer.verify(f"/users/{user_id}/avatar", expires=expires, sig=sig)
