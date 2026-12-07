import logging

import aioboto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from kokogram_shared import AppError, ErrorCode

from messages.app.config import settings

logger = logging.getLogger("messages")


class S3FileStorage:
    def __init__(self) -> None:
        self.session = aioboto3.Session()
        self.bucket = settings.S3_BUCKET
        self.endpoint_url = settings.S3_ENDPOINT_URL
        self.config = Config(
            s3={"addressing_style": "path"},
            signature_version="s3v4" if settings.S3_ACCESS_KEY else UNSIGNED,
            connect_timeout=5,
            read_timeout=15,
        )

    def _client(self):
        return self.session.client(
            "s3",
            endpoint_url=self.endpoint_url,
            region_name=settings.S3_REGION,
            aws_access_key_id=settings.S3_ACCESS_KEY or None,
            aws_secret_access_key=settings.S3_SECRET_KEY or None,
            config=self.config,
        )

    async def upload(self, key: str, data: bytes, content_type: str) -> None:
        try:
            async with self._client() as s3:
                await s3.put_object(
                    Bucket=self.bucket, Key=key, Body=data, ContentType=content_type
                )
        except (ClientError, BotoCoreError) as e:
            logger.error("s3_upload_failed", extra={"key": key, "error": str(e)})
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from e

    async def download(self, key: str) -> bytes | None:
        try:
            async with self._client() as s3:
                resp = await s3.get_object(Bucket=self.bucket, Key=key)
                return await resp["Body"].read()
        except (ClientError, BotoCoreError) as e:
            if isinstance(e, ClientError) and e.response.get("Error", {}).get("Code") in (
                "NoSuchKey",
                "404",
                "NotFound",
            ):
                return None
            logger.error("s3_download_failed", extra={"key": key, "error": str(e)})
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from e

    async def delete_prefix(self, prefix: str) -> None:
        try:
            async with self._client() as s3:
                paginator = s3.get_paginator("list_objects_v2")
                async for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                    if "Contents" in page:
                        objects = [{"Key": obj["Key"]} for obj in page["Contents"]]
                        await s3.delete_objects(Bucket=self.bucket, Delete={"Objects": objects})
        except (ClientError, BotoCoreError) as e:
            logger.error("s3_delete_failed", extra={"prefix": prefix, "error": str(e)})
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from e

    async def check_health(self) -> None:
        try:
            async with self._client() as s3:
                await s3.head_bucket(Bucket=self.bucket)
        except (ClientError, BotoCoreError, OSError) as e:
            logger.error("s3_health_failed", extra={"error": str(e)})
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE) from e
