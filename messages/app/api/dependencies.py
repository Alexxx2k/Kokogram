from functools import lru_cache
from typing import AsyncGenerator

import httpx
import redis.asyncio as aioredis
from fastapi import Depends, Request
from kokogram_shared import SystemClock, UrlSigner, UuidGenerator
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from messages.app.adapters.chats_http import HttpChatsClient
from messages.app.adapters.chats_mock import MockChatsClient
from messages.app.adapters.event_publisher import RabbitEventPublisher
from messages.app.adapters.file_storage_s3 import S3FileStorage
from messages.app.adapters.gif_http import HttpGifClient
from messages.app.adapters.gif_mock import MockGifClient
from messages.app.adapters.repo_sqlalchemy import SqlAlchemyMessageRepository
from messages.app.adapters.users_http import HttpUsersClient
from messages.app.adapters.users_mock import MockUsersClient
from messages.app.adapters.cache_redis_recent import RedisRecentMessagesCache
from messages.app.config import settings
from messages.app.services.message_policy import MessagePolicy
from messages.app.services.message_service import MessageService
from messages.app.services.chat_cleanup_service import ChatCleanupService
from messages.app.ports.recent_messages_cache import RecentMessagesCache

engine = create_async_engine(settings.DATABASE_URL, echo=False)
async_session_maker = async_sessionmaker(engine, expire_on_commit=False)

async def get_db_session() -> AsyncSession:
    async with async_session_maker() as session:
        yield session

def get_clock() -> SystemClock:
    return SystemClock()

@lru_cache
def get_file_storage() -> S3FileStorage:
    return S3FileStorage()

def get_url_signer(clock: SystemClock = Depends(get_clock)) -> UrlSigner:
    return UrlSigner(settings.URL_SIGNER_SECRET, clock)

async def get_repo(
    session: AsyncSession = Depends(get_db_session),
    clock: SystemClock = Depends(get_clock),
) -> SqlAlchemyMessageRepository:
    return SqlAlchemyMessageRepository(session, clock)

def get_id_generator() -> UuidGenerator:
    return UuidGenerator()

def get_policy(clock: SystemClock = Depends(get_clock)) -> MessagePolicy:
    return MessagePolicy(clock=clock)


async def get_redis(request: Request) -> AsyncGenerator[aioredis.Redis, None]:
    yield request.app.state.redis

def get_recent_cache(redis: aioredis.Redis = Depends(get_redis)) -> RecentMessagesCache:
    return RedisRecentMessagesCache(redis, ttl_seconds=300)


async def get_publisher(
    request: Request,
    clock: SystemClock = Depends(get_clock),
    id_generator: UuidGenerator = Depends(get_id_generator),
) -> RabbitEventPublisher:
    channel = request.app.state.rabbit_channel
    return RabbitEventPublisher(channel, id_generator)


@lru_cache
def get_chats_client_singleton():
    return MockChatsClient()

@lru_cache
def get_users_client_singleton():
    return MockUsersClient()

@lru_cache
def get_gif_client_singleton():
    return MockGifClient()

def get_chats_client():
    if settings.USE_MOCKS:
        return get_chats_client_singleton()
    return HttpChatsClient(settings.CHATS_SERVICE_URL, httpx.AsyncClient())

def get_users_client():
    if settings.USE_MOCKS:
        return get_users_client_singleton()
    return HttpUsersClient(settings.USERS_SERVICE_URL, httpx.AsyncClient())

def get_gif_client():
    if settings.USE_MOCKS:
        return get_gif_client_singleton()
    return HttpGifClient(settings.GIF_SERVICE_URL, httpx.AsyncClient())

def get_cleanup_service(
    file_storage: S3FileStorage = Depends(get_file_storage),
    recent_cache: RecentMessagesCache = Depends(get_recent_cache),
) -> ChatCleanupService:
    return ChatCleanupService(file_storage, recent_cache)

def get_message_service(
    repo: SqlAlchemyMessageRepository = Depends(get_repo),
    chats_client=Depends(get_chats_client),
    users_client=Depends(get_users_client),
    gif_client=Depends(get_gif_client),
    publisher: RabbitEventPublisher = Depends(get_publisher),
    policy: MessagePolicy = Depends(get_policy),
    id_generator: UuidGenerator = Depends(get_id_generator),
    clock: SystemClock = Depends(get_clock),
    file_storage: S3FileStorage = Depends(get_file_storage),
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
    )
