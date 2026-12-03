import os
from dataclasses import dataclass
from urllib.parse import quote


def _normalize_async_database_url(url: str) -> str:
    for prefix in ("postgresql+psycopg://", "postgresql://", "postgres://"):
        if url.startswith(prefix):
            return "postgresql+asyncpg://" + url[len(prefix) :]
    return url


def _default_database_url() -> str:
    user = os.getenv("POSTGRES_USER", "kokogram")
    password = os.getenv("POSTGRES_PASSWORD", "kokogram")
    default_host = "postgres" if os.path.exists("/.dockerenv") else "localhost"
    host = os.getenv("POSTGRES_HOST", default_host)
    port = os.getenv("POSTGRES_PORT", "5432")
    db_name = os.getenv("POSTGRES_DB", "kokogram")
    return f"postgresql+asyncpg://{user}:{password}@{host}:{port}/{db_name}"


def _env_flag(name: str, default: str = "false") -> bool:
    return os.getenv(name, default).lower() in ("true", "1", "yes")


def _default_rabbitmq_url() -> str:
    user = quote(os.getenv("RABBITMQ_USER", "kokogram"), safe="")
    password = quote(os.getenv("RABBITMQ_PASSWORD", "kokogram"), safe="")
    host = "rabbitmq" if os.path.exists("/.dockerenv") else "localhost"
    return f"amqp://{user}:{password}@{host}:5672/"


@dataclass(frozen=True)
class ChatsConfig:
    database_url: str = "postgresql+asyncpg://kokogram:kokogram@localhost:5432/kokogram"
    users_service_url: str = "http://users:8000"
    url_signer_secret: str = "kokogram-dev-secret"
    avatar_url_ttl_seconds: int = 900
    use_in_memory_repos: bool = False
    use_mock_users_client: bool = False
    use_recording_event_publisher: bool = False
    rabbitmq_url: str = "amqp://kokogram:kokogram@localhost:5672/"
    rabbitmq_exchange: str = "kokogram.events"
    use_noop_event_publisher: bool = False

    @classmethod
    def from_env(cls) -> "ChatsConfig":
        raw_db_url = os.getenv("DATABASE_URL")
        if raw_db_url:
            use_in_memory = raw_db_url == "mock" or _env_flag("USE_IN_MEMORY_REPOS")
            database_url = (
                "mock" if raw_db_url == "mock" else _normalize_async_database_url(raw_db_url)
            )
        else:
            use_in_memory = _env_flag("USE_IN_MEMORY_REPOS")
            database_url = _default_database_url()

        users_service_url = os.getenv("USERS_SERVICE_URL", "http://users:8000")
        use_mock_users = users_service_url == "mock" or _env_flag("USE_MOCK_USERS_CLIENT")

        return cls(
            database_url=database_url,
            users_service_url=users_service_url,
            url_signer_secret=os.getenv("URL_SIGNER_SECRET") or "kokogram-dev-secret",
            avatar_url_ttl_seconds=int(os.getenv("AVATAR_URL_TTL_SECONDS", "900")),
            use_in_memory_repos=use_in_memory,
            use_mock_users_client=use_mock_users,
            use_recording_event_publisher=_env_flag("USE_RECORDING_EVENT_PUBLISHER"),
            rabbitmq_url=os.getenv("RABBITMQ_URL") or _default_rabbitmq_url(),
            rabbitmq_exchange=os.getenv("RABBITMQ_EXCHANGE", "kokogram.events"),
            use_noop_event_publisher=_env_flag("USE_NOOP_EVENT_PUBLISHER"),
        )
