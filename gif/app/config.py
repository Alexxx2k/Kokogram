from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    GIPHY_API_KEY: str = ""
    GIPHY_BASE_URL: str = ""
    GIPHY_FALLBACK_BASE_URL: str = "http://localhost:8090"
    GIPHY_TIMEOUT: float = 3.0
    CACHE_TTL_SEARCH: int = 300
    CACHE_TTL_CHECK: int = 3600
    DEFAULT_LIMIT: int = 20
    REDIS_URL: str = "redis://localhost:6379/0"

    ALLOW_INSECURE_STUB_URLS: bool | None = None

    ALLOWED_HOSTS: list[str] = [
        "localhost",
        "giphy-stub",
        "giphy.com",
        "media.giphy.com",
        "i.giphy.com",
    ]

    @field_validator("ALLOW_INSECURE_STUB_URLS", mode="before")
    @classmethod
    def _empty_str_to_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @property
    def effective_giphy_base_url(self) -> str:
        if self.GIPHY_BASE_URL.strip():
            return self.GIPHY_BASE_URL.strip()
        if self.GIPHY_API_KEY.strip():
            return "https://api.giphy.com"
        return self.GIPHY_FALLBACK_BASE_URL

    @property
    def effective_allow_insecure_urls(self) -> bool:
        if self.ALLOW_INSECURE_STUB_URLS is not None:
            return self.ALLOW_INSECURE_STUB_URLS
        return self.effective_giphy_base_url.startswith("http://")


settings = Settings()
