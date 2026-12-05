import os
from dataclasses import dataclass


@dataclass(frozen=True)
class PresenceConfig:
    redis_url: str = "redis://localhost:6379/0"
    connection_ttl_seconds: int = 75
    expiration_check_interval_seconds: float = 1.0
    enable_expiration_watcher: bool = True
    gateway_url: str = "http://gateway:8000"
    use_in_memory_store: bool = False
    use_mock_gateway: bool = False
    rabbitmq_url: str = "amqp://kokogram:kokogram@localhost:5672/"
    rabbitmq_exchange: str = "kokogram.events"
    rabbitmq_queue: str = "presence.events"
    rabbitmq_prefetch_count: int = 50
    rabbitmq_retry_delay_seconds: float = 0.5
    enable_event_consumer: bool = True

    def __post_init__(self) -> None:
        if self.rabbitmq_prefetch_count < 1:
            raise ValueError("rabbitmq_prefetch_count должен быть >= 1")
        if self.rabbitmq_retry_delay_seconds < 0:
            raise ValueError("rabbitmq_retry_delay_seconds должен быть >= 0")

    @classmethod
    def from_env(cls) -> "PresenceConfig":
        in_docker = os.path.exists("/.dockerenv")
        default_redis = "redis://redis:6379/0" if in_docker else "redis://localhost:6379/0"
        redis_url = os.getenv("REDIS_URL", default_redis)
        use_in_memory = (
            os.getenv("USE_IN_MEMORY_PRESENCE_STORE", "false").lower() in ("true", "1")
            or redis_url == "mock"
        )
        gateway_url = os.getenv("GATEWAY_URL", "http://gateway:8000")
        use_mock_gw = (
            os.getenv("USE_MOCK_GATEWAY_CLIENT", "false").lower() in ("true", "1")
            or gateway_url == "mock"
        )
        ttl_seconds = int(os.getenv("CONNECTION_TTL_SECONDS", "75"))
        interval_seconds = float(os.getenv("EXPIRATION_CHECK_INTERVAL_SECONDS", "1.0"))
        enable_watcher = os.getenv("ENABLE_EXPIRATION_WATCHER", "true").lower() in ("true", "1")

        default_rabbitmq = (
            "amqp://kokogram:kokogram@rabbitmq:5672/"
            if in_docker
            else "amqp://kokogram:kokogram@localhost:5672/"
        )
        rabbitmq_url = os.getenv("RABBITMQ_URL", default_rabbitmq)
        rabbitmq_exchange = os.getenv("RABBITMQ_EXCHANGE", "kokogram.events")
        rabbitmq_queue = os.getenv("RABBITMQ_QUEUE", "presence.events")
        rabbitmq_prefetch_count = int(os.getenv("RABBITMQ_PREFETCH_COUNT", "50"))
        rabbitmq_retry_delay_seconds = float(os.getenv("RABBITMQ_RETRY_DELAY_SECONDS", "0.5"))
        enable_event_consumer = (
            os.getenv("ENABLE_EVENT_CONSUMER", "true").lower() in ("true", "1")
            and rabbitmq_url != "mock"
        )

        return cls(
            redis_url=redis_url,
            connection_ttl_seconds=ttl_seconds,
            expiration_check_interval_seconds=interval_seconds,
            enable_expiration_watcher=enable_watcher,
            gateway_url=gateway_url,
            use_in_memory_store=use_in_memory,
            use_mock_gateway=use_mock_gw,
            rabbitmq_url=rabbitmq_url,
            rabbitmq_exchange=rabbitmq_exchange,
            rabbitmq_queue=rabbitmq_queue,
            rabbitmq_prefetch_count=rabbitmq_prefetch_count,
            rabbitmq_retry_delay_seconds=rabbitmq_retry_delay_seconds,
            enable_event_consumer=enable_event_consumer,
        )
