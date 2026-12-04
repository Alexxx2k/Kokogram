import asyncio

import boto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from kokogram_shared.errors import AppError, ErrorCode

from chats.app.config import ChatsConfig
from chats.app.ports.avatar_storage import AvatarFile


class InMemoryAvatarStorage:
    def __init__(self) -> None:
        self._files: dict[str, AvatarFile] = {}

    async def put(self, key: str, avatar: AvatarFile) -> None:
        self._files[key] = avatar

    async def get(self, key: str) -> AvatarFile:
        try:
            return self._files[key]
        except KeyError as exc:
            raise AppError(ErrorCode.NOT_FOUND) from exc

    async def delete(self, key: str) -> None:
        self._files.pop(key, None)


class S3AvatarStorage:
    def __init__(self, config: ChatsConfig) -> None:
        if bool(config.s3_access_key) != bool(config.s3_secret_key):
            raise ValueError("S3_ACCESS_KEY и S3_SECRET_KEY задаются вместе")
        self._bucket = config.s3_bucket
        self._max_bytes = config.avatar_max_bytes
        self._client = boto3.client(
            "s3",
            endpoint_url=config.s3_endpoint_url,
            region_name=config.s3_region,
            aws_access_key_id=config.s3_access_key or None,
            aws_secret_access_key=config.s3_secret_key or None,
            config=Config(
                signature_version="s3v4" if config.s3_access_key else UNSIGNED,
                s3={"addressing_style": "path"},
                connect_timeout=5,
                read_timeout=15,
                retries={"max_attempts": 2, "mode": "standard"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    async def put(self, key: str, avatar: AvatarFile) -> None:
        try:
            await asyncio.to_thread(
                self._client.put_object,
                Bucket=self._bucket,
                Key=key,
                Body=avatar.data,
                ContentType=avatar.content_type,
            )
        except (BotoCoreError, ClientError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def get(self, key: str) -> AvatarFile:
        try:
            return await asyncio.to_thread(self._get, key)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in {"NoSuchKey", "NotFound", "404"}:
                raise AppError(ErrorCode.NOT_FOUND) from exc
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc
        except (BotoCoreError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    def _get(self, key: str) -> AvatarFile:
        response = self._client.get_object(Bucket=self._bucket, Key=key)
        body = response["Body"]
        try:
            content_type = response.get("ContentType")
            if content_type not in ("image/jpeg", "image/png"):
                raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
            data = body.read(self._max_bytes + 1)
        finally:
            body.close()
        if len(data) > self._max_bytes:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE)
        return AvatarFile(data=data, content_type=content_type)

    async def delete(self, key: str) -> None:
        try:
            await asyncio.to_thread(self._client.delete_object, Bucket=self._bucket, Key=key)
        except (BotoCoreError, ClientError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def check_health(self) -> None:
        try:
            await asyncio.to_thread(self._client.head_bucket, Bucket=self._bucket)
        except (BotoCoreError, ClientError, OSError) as exc:
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from exc

    async def close(self) -> None:
        await asyncio.to_thread(self._client.close)
