from collections.abc import AsyncGenerator
from functools import lru_cache

from fastapi import Depends, Request
from kokogram_shared import SystemClock, UrlSigner, UuidGenerator
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from messages.app.adapters.cache_memory_recent import MemoryRecentMessagesCache
from messages.app.adapters.cache_redis_recent import RedisRecentMessagesCache
from messages.app.adapters.chats_http import HttpChatsClient
from messages.app.adapters.chats_mock import MockChatsClient
from messages.app.adapters.event_publisher import RabbitEventPublisher, RecordingPublisher
from messages.app.adapters.file_storage_memory import MemoryFileStorage
from messages.app.adapters.file_storage_s3 import S3FileStorage
from messages.app.adapters.gif_http import HttpGifClient
from messages.app.adapters.gif_mock import MockGifClient
from messages.app.adapters.repo_memory import MemoryMessageRepository
from messages.app.adapters.repo_sqlalchemy import SqlAlchemyMessageRepository
from messages.app.adapters.users_http import HttpUsersClient
from messages.app.adapters.users_mock import MockUsersClient
from messages.app.config import settings
from messages.app.ports.chats_client import ChatsClient
from messages.app.ports.event_publisher import EventPublisher
from messages.app.ports.file_storage import FileStorage
from messages.app.ports.gif_client import GifClient
from messages.app.ports.message_repo import MessageRepository
from messages.app.ports.recent_messages_cache import RecentMessagesCache
from messages.app.ports.users_client import UsersClient
from messages.app.services.chat_cleanup_service import ChatCleanupService
from messages.app.services.message_policy import MessagePolicy
from messages.app.services.message_service import MessageService

engine = create_async_engine(settings.DATABASE_URL, echo=False)
async_session_maker = async_sessionmaker(engine, expire_on_commit=False)


async def get_db_session() -> AsyncGenerator[AsyncSession | None, None]:
    if settings.USE_MOCKS:
        yield None
        return
    async with async_session_maker() as session:
        yield session


def get_clock() -> SystemClock:
    return SystemClock()


def get_id_generator() -> UuidGenerator:
    return UuidGenerator()


def get_url_signer(clock: SystemClock = Depends(get_clock)) -> UrlSigner:
    return UrlSigner(settings.URL_SIGNING_SECRET, clock)


@lru_cache
def get_memory_repo() -> MemoryMessageRepository:
    return MemoryMessageRepository()


@lru_cache
def get_memory_file_storage() -> MemoryFileStorage:
    return MemoryFileStorage()


@lru_cache
def get_s3_file_storage() -> S3FileStorage:
    return S3FileStorage()


@lru_cache
def get_memory_recent_cache() -> MemoryRecentMessagesCache:
    return MemoryRecentMessagesCache(ttl_seconds=settings.RECENT_CACHE_TTL)


@lru_cache
def get_chats_client_singleton() -> MockChatsClient:
    return MockChatsClient()


@lru_cache
def get_users_client_singleton() -> MockUsersClient:
    return MockUsersClient()


@lru_cache
def get_gif_client_singleton() -> MockGifClient:
    return MockGifClient()


@lru_cache
def get_recording_publisher() -> RecordingPublisher:
    return RecordingPublisher(clock=SystemClock(), id_generator=UuidGenerator())


async def get_repo(
    session: AsyncSession | None = Depends(get_db_session),
    clock: SystemClock = Depends(get_clock),
) -> MessageRepository:
    if settings.USE_MOCKS:
        return get_memory_repo()
    assert session is not None
    return SqlAlchemyMessageRepository(session, clock)


def get_policy(clock: SystemClock = Depends(get_clock)) -> MessagePolicy:
    return MessagePolicy(clock=clock)


def get_file_storage() -> FileStorage:
    if settings.USE_MOCKS:
        return get_memory_file_storage()
    return get_s3_file_storage()


def get_recent_cache(request: Request) -> RecentMessagesCache:
    if settings.USE_MOCKS:
        return get_memory_recent_cache()
    return RedisRecentMessagesCache(request.app.state.redis, ttl_seconds=settings.RECENT_CACHE_TTL)


def get_chats_client(request: Request) -> ChatsClient:
    if settings.USE_MOCKS:
        return get_chats_client_singleton()
    return HttpChatsClient(settings.CHATS_SERVICE_URL, request.app.state.http_client)


def get_users_client(request: Request) -> UsersClient:
    if settings.USE_MOCKS:
        return get_users_client_singleton()
    return HttpUsersClient(settings.USERS_SERVICE_URL, request.app.state.http_client)


def get_gif_client(request: Request) -> GifClient:
    if settings.USE_MOCKS:
        return get_gif_client_singleton()
    return HttpGifClient(settings.GIF_SERVICE_URL, request.app.state.http_client)


async def get_event_publisher(
    request: Request,
    clock: SystemClock = Depends(get_clock),
    id_generator: UuidGenerator = Depends(get_id_generator),
) -> EventPublisher:
    if settings.USE_MOCKS:
        return get_recording_publisher()
    return RabbitEventPublisher(
        request.app.state.rabbit_channel, id_generator=id_generator, clock=clock
    )


def get_cleanup_service(
    file_storage: FileStorage = Depends(get_file_storage),
    recent_cache: RecentMessagesCache = Depends(get_recent_cache),
) -> ChatCleanupService:
    return ChatCleanupService(file_storage=file_storage, recent_cache=recent_cache)


async def get_message_service(
    repo: MessageRepository = Depends(get_repo),
    chats_client: ChatsClient = Depends(get_chats_client),
    users_client: UsersClient = Depends(get_users_client),
    gif_client: GifClient = Depends(get_gif_client),
    publisher: EventPublisher = Depends(get_event_publisher),
    policy: MessagePolicy = Depends(get_policy),
    id_generator: UuidGenerator = Depends(get_id_generator),
    clock: SystemClock = Depends(get_clock),
    file_storage: FileStorage = Depends(get_file_storage),
    url_signer: UrlSigner = Depends(get_url_signer),
    recent_cache: RecentMessagesCache = Depends(get_recent_cache),
) -> MessageService:
    return MessageService(
        repo=repo,
        chats_client=chats_client,
        users_client=users_client,
        gif_client=gif_client,
        publisher=publisher,
        policy=policy,
        id_generator=id_generator,
        clock=clock,
        file_storage=file_storage,
        url_signer=url_signer,
        recent_cache=recent_cache,
        default_page_limit=settings.DEFAULT_PAGE_LIMIT,
    )
