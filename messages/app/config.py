from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    USE_MOCKS: bool = True
    CHATS_SERVICE_URL: str = "http://chats:8000"
    USERS_SERVICE_URL: str = "http://users:8000"
    DATABASE_URL: str = "postgresql+asyncpg://kokogram:kokogram@localhost:5432/kokogram"
    DEFAULT_PAGE_LIMIT: int = 30
    MAX_PAGE_LIMIT: int = 100

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


settings = Settings()
