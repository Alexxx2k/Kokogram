import asyncio
import logging
from dataclasses import dataclass, field
from typing import Annotated
from uuid import UUID

import httpx
from fastapi import Depends, FastAPI, Header, Request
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

from chats.app.adapters.avatar_inspector import PillowAvatarInspector
from chats.app.adapters.avatar_storage import InMemoryAvatarStorage, S3AvatarStorage
from chats.app.adapters.http_users_client import HttpUsersClient
from chats.app.adapters.in_memory_repositories import (
    InMemoryChatRepository,
    InMemoryMemberRepository,
)
from chats.app.adapters.in_memory_users_client import InMemoryUsersClient
from chats.app.adapters.noop_event_publisher import NoopEventPublisher
from chats.app.adapters.rabbit_event_publisher import RabbitEventPublisher
from chats.app.adapters.recording_event_publisher import RecordingEventPublisher
from chats.app.adapters.sqlalchemy_repositories import (
    SqlAlchemyChatRepository,
    SqlAlchemyMemberRepository,
)
from chats.app.config import ChatsConfig
from chats.app.ports.avatar_storage import AvatarInspector, AvatarStorage
from chats.app.ports.chat_repository import ChatRepository
from chats.app.ports.event_publisher import EventPublisher
from chats.app.ports.member_repository import MemberRepository
from chats.app.ports.users_client import UsersClient
from chats.app.services.chat_query_service import ChatQueryService
from chats.app.services.chat_service import ChatService
from chats.app.services.membership_service import MembershipService

logger = logging.getLogger(__name__)

_clock = SystemClock()
_id_generator = UuidGenerator()


@dataclass
class _AppResources:
    in_memory_member_repo: InMemoryMemberRepository = field(
        default_factory=InMemoryMemberRepository
    )
    in_memory_chat_repo: InMemoryChatRepository = field(init=False)
    in_memory_users_client: InMemoryUsersClient = field(default_factory=InMemoryUsersClient)
    recording_event_publisher: RecordingEventPublisher = field(
        default_factory=RecordingEventPublisher
    )
    noop_event_publisher: NoopEventPublisher = field(default_factory=NoopEventPublisher)
    rabbit_event_publishers: dict[asyncio.AbstractEventLoop, RabbitEventPublisher] = field(
        default_factory=dict
    )
    in_memory_avatar_storage: InMemoryAvatarStorage = field(default_factory=InMemoryAvatarStorage)
    s3_avatar_storage: S3AvatarStorage | None = None
    engines: dict[
        tuple[int, str],
        tuple[asyncio.AbstractEventLoop, AsyncEngine, async_sessionmaker[AsyncSession]],
    ] = field(default_factory=dict)
    http_clients: dict[int, tuple[asyncio.AbstractEventLoop, httpx.AsyncClient]] = field(
        default_factory=dict
    )

    def __post_init__(self) -> None:
        self.in_memory_chat_repo = InMemoryChatRepository(self.in_memory_member_repo)


def init_app_state(application: FastAPI, config: ChatsConfig | None = None) -> None:
    application.state.explicit_config = config
    application.state.chats_resources = _AppResources()


def get_app_resources(application: FastAPI) -> _AppResources:
    resources = getattr(application.state, "chats_resources", None)
    if resources is None:
        resources = _AppResources()
        application.state.chats_resources = resources
    return resources


def get_chats_config(request: Request) -> ChatsConfig:
    explicit_config = getattr(request.app.state, "explicit_config", None)
    if explicit_config is not None:
        return explicit_config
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


async def get_session_factory(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> async_sessionmaker[AsyncSession] | None:
    if config.use_in_memory_repos:
        return None

    resources = get_app_resources(request.app)
    stale_keys = [key for key, (loop, _, _) in resources.engines.items() if loop.is_closed()]
    for key in stale_keys:
        resources.engines.pop(key, None)

    loop = asyncio.get_running_loop()
    key = (id(loop), config.database_url)
    cached = resources.engines.get(key)
    if cached is not None:
        stored_loop, _, factory = cached
        if stored_loop is loop and not stored_loop.is_closed():
            return factory

    engine = create_async_engine(
        config.database_url,
        pool_pre_ping=True,
        pool_timeout=5,
        connect_args={"timeout": 5},
    )
    factory = async_sessionmaker(
        engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    resources.engines[key] = (loop, engine, factory)
    return factory


async def get_http_client(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> httpx.AsyncClient | None:
    if config.use_mock_users_client:
        return None

    resources = get_app_resources(request.app)
    stale_keys = [
        key
        for key, (loop, client) in resources.http_clients.items()
        if loop.is_closed() or client.is_closed
    ]
    for key in stale_keys:
        resources.http_clients.pop(key, None)

    loop = asyncio.get_running_loop()
    key = id(loop)
    cached = resources.http_clients.get(key)
    if cached is not None:
        stored_loop, client = cached
        if stored_loop is loop and not stored_loop.is_closed() and not client.is_closed:
            return client

    client = httpx.AsyncClient(timeout=httpx.Timeout(5.0))
    resources.http_clients[key] = (loop, client)
    return client


async def close_app_resources(application: FastAPI) -> None:
    resources = getattr(application.state, "chats_resources", None)
    if resources is None:
        return

    current_loop = asyncio.get_running_loop()

    storage = resources.s3_avatar_storage
    resources.s3_avatar_storage = None
    if storage is not None:
        try:
            await storage.close()
        except Exception:
            logger.warning("Failed to close S3 client", exc_info=True)

    publisher = resources.rabbit_event_publishers.pop(current_loop, None)
    if publisher is not None:
        try:
            await publisher.close()
        except Exception:
            logger.warning("Failed to close RabbitMQ connection", exc_info=True)

    engines = list(resources.engines.values())
    resources.engines.clear()
    for stored_loop, engine, _ in engines:
        if stored_loop is current_loop and not stored_loop.is_closed():
            try:
                await engine.dispose()
            except Exception:
                logger.warning("Failed to dispose SQLAlchemy engine", exc_info=True)

    clients = list(resources.http_clients.values())
    resources.http_clients.clear()
    for stored_loop, client in clients:
        if stored_loop is current_loop and not stored_loop.is_closed() and not client.is_closed:
            try:
                await client.aclose()
            except Exception:
                logger.warning("Failed to close httpx client", exc_info=True)


def get_chat_repository(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    session_factory: Annotated[
        async_sessionmaker[AsyncSession] | None,
        Depends(get_session_factory),
    ],
) -> ChatRepository:
    if config.use_in_memory_repos or session_factory is None:
        return get_app_resources(request.app).in_memory_chat_repo
    return SqlAlchemyChatRepository(session_factory)


def get_member_repository(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    session_factory: Annotated[
        async_sessionmaker[AsyncSession] | None,
        Depends(get_session_factory),
    ],
) -> MemberRepository:
    if config.use_in_memory_repos or session_factory is None:
        return get_app_resources(request.app).in_memory_member_repo
    return SqlAlchemyMemberRepository(session_factory)


def get_users_client(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    http_client: Annotated[httpx.AsyncClient | None, Depends(get_http_client)],
) -> UsersClient:
    if config.use_mock_users_client or http_client is None:
        return get_app_resources(request.app).in_memory_users_client
    return HttpUsersClient(base_url=config.users_service_url, client=http_client)


async def get_rabbit_event_publisher(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> RabbitEventPublisher | None:
    if config.use_recording_event_publisher or config.use_noop_event_publisher:
        return None
    resources = get_app_resources(request.app)
    publishers = resources.rabbit_event_publishers
    for closed_loop in [loop for loop in publishers if loop.is_closed()]:
        publishers.pop(closed_loop)
    loop = asyncio.get_running_loop()
    if loop not in publishers:
        publishers[loop] = RabbitEventPublisher(config.rabbitmq_url, config.rabbitmq_exchange)
    return publishers[loop]


async def get_event_publisher(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
    rabbit: Annotated[RabbitEventPublisher | None, Depends(get_rabbit_event_publisher)],
) -> EventPublisher:
    if rabbit is not None:
        return rabbit
    resources = get_app_resources(request.app)
    if config.use_recording_event_publisher:
        return resources.recording_event_publisher
    return resources.noop_event_publisher


async def get_s3_avatar_storage(
    request: Request,
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> S3AvatarStorage | None:
    if config.use_in_memory_avatar_storage:
        return None
    resources = get_app_resources(request.app)
    if resources.s3_avatar_storage is None:
        resources.s3_avatar_storage = S3AvatarStorage(config)
    return resources.s3_avatar_storage


async def get_avatar_storage(
    request: Request,
    storage: Annotated[S3AvatarStorage | None, Depends(get_s3_avatar_storage)],
) -> AvatarStorage:
    if storage is not None:
        return storage
    return get_app_resources(request.app).in_memory_avatar_storage


def get_avatar_inspector() -> AvatarInspector:
    return PillowAvatarInspector()


def get_chat_service(
    chat_repo: Annotated[ChatRepository, Depends(get_chat_repository)],
    member_repo: Annotated[MemberRepository, Depends(get_member_repository)],
    users_client: Annotated[UsersClient, Depends(get_users_client)],
    event_publisher: Annotated[EventPublisher, Depends(get_event_publisher)],
    clock: Annotated[Clock, Depends(get_clock)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    url_signer: Annotated[UrlSigner, Depends(get_url_signer)],
    avatar_storage: Annotated[AvatarStorage, Depends(get_avatar_storage)],
    avatar_inspector: Annotated[AvatarInspector, Depends(get_avatar_inspector)],
    config: Annotated[ChatsConfig, Depends(get_chats_config)],
) -> ChatService:
    return ChatService(
        chat_repo=chat_repo,
        member_repo=member_repo,
        users_client=users_client,
        event_publisher=event_publisher,
        clock=clock,
        id_generator=id_generator,
        url_signer=url_signer,
        avatar_storage=avatar_storage,
        avatar_inspector=avatar_inspector,
        avatar_max_bytes=config.avatar_max_bytes,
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


def get_membership_service(
    chat_repo: Annotated[ChatRepository, Depends(get_chat_repository)],
    member_repo: Annotated[MemberRepository, Depends(get_member_repository)],
    users_client: Annotated[UsersClient, Depends(get_users_client)],
    event_publisher: Annotated[EventPublisher, Depends(get_event_publisher)],
    clock: Annotated[Clock, Depends(get_clock)],
    id_generator: Annotated[IdGenerator, Depends(get_id_generator)],
    avatar_storage: Annotated[AvatarStorage, Depends(get_avatar_storage)],
) -> MembershipService:
    return MembershipService(
        chat_repo, member_repo, users_client, event_publisher, clock, id_generator, avatar_storage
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
