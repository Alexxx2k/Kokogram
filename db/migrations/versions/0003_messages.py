from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    DATABASE_URL: str = "postgresql+asyncpg://kokogram:kokogram@localhost:5432/kokogram"
    DEFAULT_PAGE_LIMIT: int = 30
    MAX_PAGE_LIMIT: int = 100

    S3_ENDPOINT_URL: str = "http://localhost:8333"
    S3_REGION: str = "us-east-1"
    S3_BUCKET: str = "kokogram"
    S3_ACCESS_KEY: str = ""
    S3_SECRET_KEY: str = ""

    URL_SIGNING_SECRET: str = "kokogram-test-signing-secret"

    REDIS_URL: str = "redis://localhost:6379/0"
    RECENT_CACHE_TTL: int = 300

    RABBITMQ_URL: str = "amqp://kokogram:kokogram@localhost:5672/"

    CHATS_SERVICE_URL: str = "http://localhost:8002"
    USERS_SERVICE_URL: str = "http://localhost:8003"
    GIF_SERVICE_URL: str = "http://localhost:8004"

    USE_MOCKS: bool = False


settings = Settings()
