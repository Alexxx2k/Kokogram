from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    GIPHY_BASE_URL: str = "http://localhost:8090"
    GIPHY_TIMEOUT: float = 1.0
    CACHE_TTL_SEARCH: int = 300
    CACHE_TTL_CHECK: int = 3600
    DEFAULT_LIMIT: int = 20
    REDIS_URL: str = "redis://localhost:6379/0"

    ALLOW_INSECURE_STUB_URLS: bool = False

    ALLOWED_HOSTS: list[str] = [
        "localhost",
        "giphy-stub",
        "giphy.com",
        "media.giphy.com",
        "i.giphy.com",
    ]


settings = Settings()
