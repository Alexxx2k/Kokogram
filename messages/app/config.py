from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    USE_MOCKS: bool = True
    CHATS_SERVICE_URL: str = "http://chats:8000"
    USERS_SERVICE_URL: str = "http://users:8000"
    DATABASE_URL: str = "postgresql+asyncpg://kokogram:kokogram@localhost:5432/kokogram"
    DEFAULT_PAGE_LIMIT: int = 30
    MAX_PAGE_LIMIT: int = 100
    S3_ENDPOINT_URL: str = "http://localhost:8333"
    S3_REGION: str = "us-east-1"
    S3_BUCKET: str = "kokogram"
    S3_ACCESS_KEY: str = ""
    S3_SECRET_KEY: str = ""
    URL_SIGNER_SECRET: str = "kokogram-test-signing-secret"

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


settings = Settings()
