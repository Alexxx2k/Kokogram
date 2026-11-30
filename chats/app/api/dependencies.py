from typing import Annotated
from uuid import UUID

import httpx
from fastapi import Depends, Header
from kokogram_shared.clock import Clock, SystemClock
from kokogram_shared.errors import AppError, ErrorCode
from kokogram_shared.ids import IdGenerator, UuidGenerator
from kokogram_shared.url_signer import UrlSigner
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from chats.app.adapters.http_users_client import HttpUsersClient
from chats.app.adapters.in_memory_repositories import (
    InMemoryChatRepository,
    InMemoryMemberRepository,
)
from chats.app.adapters.in_memory_users_client import InMemoryUsersClient
from chats.app.adapters.recording_event_publisher import RecordingEventPublisher
from chats.app.adapters.sqlalchemy_repositories import (
    SqlAlchemyChatRepository,
    SqlAlchemyMemberRepository,
)
from chats.app.config import ChatsConfig
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.event_publisher import EventPublisher
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services.chat_query_service import ChatQueryService
from chats.app.services.chat_service import ChatService

_clock = SystemClock()
_id_generator = UuidGenerator()
_in_memory_member_repo = InMemoryMemberRepository()
_in_memory_chat_repo = InMemoryChatRepository(_in_memory_member_repo)
_in_memory_users_client = InMemoryUsersClient()
_recording_event_publisher = RecordingEventPublisher()

_db_engine: AsyncEngine | None = None
_session_factory: async_sessionmaker[AsyncSession] | None = None
_http_client: httpx.AsyncClient | None = None


def get_chats_config() -> ChatsConfig:
    return ChatsConfig.from_env()


def get_clock() -> Clock:
    return _clock


def get_id_generator() -> IdGenerator:
    return _id_generator


def get_url_signer(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    clock: Annotated[Clock, Depends(get_clock)],
) -> UrlSigner:
    return UrlSigner(
        secret=config.url_signer_secret,
        clock=clock,
        ttl=config.avatar_url_ttl_seconds,
    )


def get_session_factory(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> async_sessionmaker[AsyncSession] | None:
    global _db_engine, _session_factory
    if config.use_in_memory_repos:
        return None
    if _session_factory is None:
        _db_engine = create_async_engine(config.database_url, pool_pre_ping=True)
        _session_factory = async_sessionmaker(
            _db_engine,
            class_=AsyncSession,
            expire_on_commit=False,
        )
    return _session_factory


async def close_db() -> None:
    global _db_engine, _session_factory
    if _db_engine is not None:
        try:
            await _db_engine.dispose()
        finally:
            _db_engine = None
            _session_factory = None


def get_http_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(timeout=httpx.Timeout(5.0))
    return _http_client


async def close_http_client() -> None:
    global _http_client
    if _http_client is not None:
        try:
            if not _http_client.is_closed:
                await _http_client.aclose()
        finally:
            _http_client = None


def get_chat_repository(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    session_factory: Annotated[
        async_sessionmaker[AsyncSession] | None,
        Depends(get_session_factory),
    ],
) -> ChatRepository:
    if config.use_in_memory_repos or session_factory is None:
        return _in_memory_chat_repo
    return SqlAlchemyChatRepository(session_factory)


def get_member_repository(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    session_factory: Annotated[
        async_sessionmaker[AsyncSession] | None,
        Depends(get_session_factory),
    ],
) -> MemberRepository:
    if config.use_in_memory_repos or session_factory is None:
        return _in_memory_member_repo
    return SqlAlchemyMemberRepository(session_factory)


def get_users_client(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    http_client: Annotated[httpx.AsyncClient, Depends(get_http_client)],
) -> UsersClient:
    if config.use_mock_users_client:
        return _in_memory_users_client
    return HttpUsersClient(base_url=config.users_service_url, client=http_client)


def get_event_publisher(
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> EventPublisher:
    _ = config
    return _recording_event_publisher


def get_chat_service(
    chat_repo: Annotated[ChatRepository, Depends(get_chat_repository)],
    member_repo: Annotated[MemberRepository, Depends(get_member_repository)],
    users_client: Annotated[UsersClient, Depends(get_users_client)],
    event_publisher: Annotated[EventPublisher, Depends(get_event_publisher)],
    clock: Annotated[Clock, Depends(get_clock)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    url_signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> ChatService:
    return ChatService(
        chat_repo=chat_repo,
        member_repo=member_repo,
        users_client=users_client,
        event_publisher=event_publisher,
        clock=clock,
        id_generator=id_generator,
        url_signer=url_signer,
    )


def get_chat_query_service(
    chat_repo: Annotated[ChatRepository, Depends(get_chat_repository)],
    member_repo: Annotated[MemberRepository, Depends(get_member_repository)],
    users_client: Annotated[UsersClient, Depends(get_users_client)],
    url_signer: Annotated[UrlSigner, Depends(get_url_signer)],
) -> ChatQueryService:
    return ChatQueryService(
        chat_repo=chat_repo,
        member_repo=member_repo,
        users_client=users_client,
        url_signer=url_signer,
    )


def get_current_user_id(
    x_user_id: Annotated[str | None, Header(alias="X-User-Id")] = None,
) -> UUID:
    if not x_user_id:
        raise AppError(ErrorCode.UNAUTHORIZED)
    try:
        return UUID(x_user_id)
    except ValueError as exc:
        raise AppError(ErrorCode.UNAUTHORIZED) from exc
