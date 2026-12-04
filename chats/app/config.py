import os
from dataclasses import dataclass
from urllib.parse import quote

DEFAULT_AVATAR_MAX_BYTES = 5 * 1024 * 1024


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
    s3_endpoint_url: str = "http://localhost:8333"
    s3_bucket: str = "kokogram"
    s3_region: str = "us-east-1"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    avatar_max_bytes: int = DEFAULT_AVATAR_MAX_BYTES
    use_in_memory_avatar_storage: bool = False

    def __post_init__(self) -> None:
        if self.avatar_max_bytes <= 0:
            raise ValueError("AVATAR_MAX_BYTES должен быть положительным")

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
        s3_host = "seaweedfs" if os.path.exists("/.dockerenv") else "localhost"

        return cls(
            database_url=database_url,
            users_service_url=users_service_url,
            url_signer_secret=(
                os.getenv("URL_SIGNING_SECRET")
                or os.getenv("URL_SIGNER_SECRET")
                or "kokogram-dev-secret"
            ),
            avatar_url_ttl_seconds=int(os.getenv("AVATAR_URL_TTL_SECONDS", "900")),
            use_in_memory_repos=use_in_memory,
            use_mock_users_client=use_mock_users,
            use_recording_event_publisher=_env_flag("USE_RECORDING_EVENT_PUBLISHER"),
            rabbitmq_url=os.getenv("RABBITMQ_URL") or _default_rabbitmq_url(),
            rabbitmq_exchange=os.getenv("RABBITMQ_EXCHANGE", "kokogram.events"),
            use_noop_event_publisher=_env_flag("USE_NOOP_EVENT_PUBLISHER"),
            s3_endpoint_url=os.getenv("S3_ENDPOINT_URL") or f"http://{s3_host}:8333",
            s3_bucket=os.getenv("S3_BUCKET", "kokogram"),
            s3_region=os.getenv("S3_REGION", "us-east-1"),
            s3_access_key=os.getenv("S3_ACCESS_KEY", ""),
            s3_secret_key=os.getenv("S3_SECRET_KEY", ""),
            avatar_max_bytes=int(os.getenv("AVATAR_MAX_BYTES", str(DEFAULT_AVATAR_MAX_BYTES))),
            use_in_memory_avatar_storage=_env_flag("USE_IN_MEMORY_AVATAR_STORAGE"),
        )
