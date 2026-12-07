import io
import logging
from typing import Literal

from kokogram_shared import AppError, Clock, ErrorCode, IdGenerator, UrlSigner
from PIL import Image

from messages.app.models import (
    AttachmentDTO,
    EditMessageRequest,
    MembershipDTO,
    MessageDTO,
    ReplyToDTO,
    SendMessageRequest,
)
from messages.app.ports.chats_client import ChatsClient
from messages.app.ports.event_publisher import EventPublisher
from messages.app.ports.file_storage import FileStorage
from messages.app.ports.gif_client import GifClient
from messages.app.ports.message_repo import MessageRepository
from messages.app.ports.recent_messages_cache import RecentMessagesCache
from messages.app.ports.users_client import UsersClient
from messages.app.services.message_policy import MessagePolicy

logger = logging.getLogger("messages")


class MessageService:
    def __init__(
        self,
        repo: MessageRepository,
        chats_client: ChatsClient,
        users_client: UsersClient,
        gif_client: GifClient,
        publisher: EventPublisher,
        policy: MessagePolicy,
        id_generator: IdGenerator,
        clock: Clock,
        file_storage: FileStorage,
        url_signer: UrlSigner,
        recent_cache: RecentMessagesCache,
        default_page_limit: int = 30,
    ):
        self.repo = repo
        self.chats_client = chats_client
        self.users_client = users_client
        self.gif_client = gif_client
        self.publisher = publisher
        self.policy = policy
        self.id_generator = id_generator
        self.clock = clock
        self.file_storage = file_storage
        self.url_signer = url_signer
        self.recent_cache = recent_cache
        self.default_page_limit = default_page_limit

    def _get_recipient_ids(self, membership: MembershipDTO) -> list[str]:
        return [m.user_id for m in membership.members]

    async def send_message(
        self,
        chat_id: str,
        user_id: str,
        request: SendMessageRequest,
        file_bytes: bytes | None = None,
        file_name: str | None = None,
        file_content_type: str | None = None,
    ) -> MessageDTO:
        if file_bytes is not None and request.gif_url:
            raise AppError(
                ErrorCode.VALIDATION_ERROR,
                details=[{"field": "file", "reason": "cannot_send_file_and_gif_together"}],
            )

        self.policy.validate_content(
            request.text,
            request.entities,
            has_attachment=bool(file_bytes is not None or request.gif_url),
        )

        membership = await self.chats_client.check_membership(chat_id, user_id)
        if not membership.is_member:
            logger.warning(
                "send_failed_not_member",
                extra={"chat_id": chat_id, "user_id": user_id},
            )
            raise AppError(ErrorCode.NOT_MEMBER)

        if membership.chat_type == "personal":
            peer_id = next(
                (m.user_id for m in membership.members if m.user_id != user_id),
                None,
            )
            if peer_id:
                is_blocked = await self.users_client.check_blocked(user_id, peer_id)
                if is_blocked:
                    logger.warning(
                        "send_failed_blocked",
                        extra={
                            "chat_id": chat_id,
                            "user_id": user_id,
                            "peer_id": peer_id,
                        },
                    )
                    raise AppError(ErrorCode.BLOCKED)

        if request.reply_to_id:
            original_msg = await self.repo.get_by_id(request.reply_to_id)
            if not original_msg or original_msg.chat_id != chat_id:
                logger.warning(
                    "send_failed_invalid_reply",
                    extra={"chat_id": chat_id, "reply_to_id": request.reply_to_id},
                )
                raise AppError(ErrorCode.NOT_FOUND)

        message = MessageDTO(
            id=str(self.id_generator.new_id()),
            chat_id=chat_id,
            sender_id=user_id,
            text=request.text,
            entities=request.entities or [],
            created_at=self.clock.now(),
            edited_at=None,
            status="sent",
            is_reply=bool(request.reply_to_id),
            reply_to_id=request.reply_to_id,
        )

        if file_bytes is not None:
            if len(file_bytes) > 52428800:
                raise AppError(ErrorCode.FILE_TOO_LARGE)

            prefix = f"chats/{chat_id}/{message.id}/"
            storage_key = f"{prefix}{file_name}"
            content_type = file_content_type or "application/octet-stream"
            await self.file_storage.upload(storage_key, file_bytes, content_type)

            preview_key = None
            if file_content_type and file_content_type.startswith("image/"):
                try:
                    img = Image.open(io.BytesIO(file_bytes))
                    if img.mode not in ("RGB", "L"):
                        img = img.convert("RGB")
                    img.thumbnail((300, 300))
                    img_bytes = io.BytesIO()
                    img.save(img_bytes, format="JPEG")
                    preview_key = f"{prefix}preview.jpg"
                    await self.file_storage.upload(preview_key, img_bytes.getvalue(), "image/jpeg")
                except Exception:
                    logger.warning("preview_generation_failed", exc_info=True)

            message.attachment = AttachmentDTO(
                kind="file",
                storage_key=storage_key,
                preview_key=preview_key,
                file_name=file_name,
                mime_type=file_content_type,
                size_bytes=len(file_bytes),
            )
        elif request.gif_url:
            gif_check = await self.gif_client.check_gif(request.gif_url)
            if not gif_check.get("valid"):
                reason = gif_check.get("reason")
                if reason == "file_too_large":
                    raise AppError(ErrorCode.FILE_TOO_LARGE)
                raise AppError(
                    ErrorCode.VALIDATION_ERROR,
                    details=[{"field": "gif_url", "reason": "gif_invalid"}],
                )
            message.attachment = AttachmentDTO(
                kind="gif",
                url=request.gif_url,
            )

        await self.repo.save(message)
        logger.info(
            "message_created",
            extra={"message_id": message.id, "chat_id": chat_id, "sender_id": user_id},
        )

        await self.recent_cache.invalidate(chat_id)
        await self._attach_attachment_urls(message)
        await self._populate_reply_to(message)

        recipient_ids = self._get_recipient_ids(membership)
        await self.publisher.publish_message_created(message, recipient_ids)

        return message

    async def get_message_by_id(self, message_id: str, user_id: str | None = None) -> MessageDTO:
        message = await self.repo.get_by_id(message_id)
        if not message:
            raise AppError(ErrorCode.NOT_FOUND)

        if user_id:
            if await self.repo.is_hidden_for_user(message_id, user_id):
                raise AppError(ErrorCode.NOT_FOUND)

            membership = await self.chats_client.check_membership(message.chat_id, user_id)
            if not membership.is_member:
                raise AppError(ErrorCode.NOT_MEMBER)
            await self._populate_status(message, user_id, membership)

        await self._populate_reply_to(message)
        await self._attach_attachment_urls(message)
        return message

    async def get_attachment_content(
        self, message_id: str, preview: bool = False
    ) -> tuple[bytes, str]:
        message = await self.repo.get_by_id(message_id)
        if not message or not message.attachment:
            raise AppError(ErrorCode.NOT_FOUND)

        if preview and not message.attachment.preview_key:
            raise AppError(ErrorCode.NOT_FOUND)

        key = message.attachment.preview_key if preview else message.attachment.storage_key
        if not key:
            raise AppError(ErrorCode.NOT_FOUND)

        content = await self.file_storage.download(key)
        if content is None:
            raise AppError(ErrorCode.NOT_FOUND)

        mime_type = (
            "image/jpeg"
            if preview
            else (message.attachment.mime_type or "application/octet-stream")
        )
        return content, mime_type

    async def get_history(
        self, chat_id: str, user_id: str, limit: int, before: str | None
    ) -> tuple[list[MessageDTO], str | None]:
        membership = await self.chats_client.check_membership(chat_id, user_id)
        if not membership.is_member:
            logger.warning(
                "history_failed_not_member",
                extra={"chat_id": chat_id, "user_id": user_id},
            )
            raise AppError(ErrorCode.NOT_MEMBER)

        if before is None and limit == self.default_page_limit:
            cached = await self.recent_cache.get(chat_id)
            if cached is not None:
                logger.info("history_cache_hit", extra={"chat_id": chat_id})
                raw_messages, next_cursor = cached
            else:
                raw_messages, next_cursor = await self.repo.get_recent_raw(chat_id, limit)
                await self.recent_cache.set(chat_id, raw_messages, next_cursor)

            hidden_ids = await self.repo.get_hidden_message_ids(
                user_id, [m.id for m in raw_messages]
            )
            messages = [m for m in raw_messages if m.id not in hidden_ids]
        else:
            messages, next_cursor = await self.repo.get_history(chat_id, user_id, limit, before)

        reply_ids = list(
            dict.fromkeys(m.reply_to_id for m in messages if m.is_reply and m.reply_to_id)
        )
        originals_by_id = await self.repo.get_by_ids(reply_ids) if reply_ids else {}

        for msg in messages:
            original_msg = originals_by_id.get(msg.reply_to_id) if msg.reply_to_id else None
            self._apply_reply_to(msg, original_msg)
            await self._populate_status(msg, user_id, membership)
            await self._attach_attachment_urls(msg)

        return messages, next_cursor

    async def edit_message(
        self, message_id: str, user_id: str, request: EditMessageRequest
    ) -> MessageDTO:
        message = await self.repo.get_by_id(message_id)
        if not message:
            raise AppError(ErrorCode.NOT_FOUND)

        try:
            self.policy.check_author(message.sender_id, user_id)
            self.policy.check_edit_window(message.created_at)
        except AppError as e:
            logger.warning(
                "edit_failed",
                extra={"message_id": message_id, "user_id": user_id, "error": str(e)},
            )
            raise

        self.policy.validate_content(
            request.text, request.entities, has_attachment=message.attachment is not None
        )

        updated_message = message.model_copy(
            update={
                "text": request.text,
                "entities": request.entities or [],
                "edited_at": self.clock.now(),
            }
        )

        await self.repo.save(updated_message)
        logger.info(
            "message_edited",
            extra={"message_id": message_id, "user_id": user_id},
        )

        await self.recent_cache.invalidate(message.chat_id)

        membership = await self.chats_client.check_membership(message.chat_id, user_id)

        await self._populate_reply_to(updated_message)
        await self._populate_status(updated_message, user_id, membership)
        await self._attach_attachment_urls(updated_message)

        recipient_ids = self._get_recipient_ids(membership)
        await self.publisher.publish_message_edited(updated_message, recipient_ids)

        return updated_message

    async def delete_message(
        self, message_id: str, user_id: str, scope: Literal["all", "me"]
    ) -> None:
        message = await self.repo.get_by_id(message_id)
        if not message:
            raise AppError(ErrorCode.NOT_FOUND)

        try:
            self.policy.check_author(message.sender_id, user_id)
        except AppError:
            logger.warning(
                "delete_failed_forbidden",
                extra={"message_id": message_id, "user_id": user_id},
            )
            raise

        if scope == "all":
            await self.repo.mark_deleted_for_all(message_id)
            logger.info(
                "message_deleted_for_all",
                extra={"message_id": message_id, "user_id": user_id},
            )

            if message.attachment and message.attachment.storage_key:
                prefix = f"chats/{message.chat_id}/{message_id}/"
                await self.file_storage.delete_prefix(prefix)

            await self.recent_cache.invalidate(message.chat_id)

            membership = await self.chats_client.check_membership(message.chat_id, user_id)
            recipient_ids = self._get_recipient_ids(membership)

            await self.publisher.publish_message_deleted(message_id, message.chat_id, recipient_ids)
        elif scope == "me":
            await self.repo.hide_for_user(message_id, user_id)
            logger.info(
                "message_hidden_for_user",
                extra={"message_id": message_id, "user_id": user_id},
            )
        else:
            raise AppError(
                ErrorCode.VALIDATION_ERROR,
                details=[{"field": "scope", "reason": "invalid_scope"}],
            )

    async def mark_read(self, chat_id: str, user_id: str) -> None:
        membership = await self.chats_client.check_membership(chat_id, user_id)
        if not membership.is_member:
            logger.warning(
                "read_failed_not_member",
                extra={"chat_id": chat_id, "user_id": user_id},
            )
            raise AppError(ErrorCode.NOT_MEMBER)

        last_read_at = self.clock.now()
        await self.chats_client.update_last_read(chat_id, user_id, last_read_at)

        logger.info(
            "messages_read",
            extra={"chat_id": chat_id, "user_id": user_id},
        )

        recipient_ids = self._get_recipient_ids(membership)

        await self.publisher.publish_message_read(chat_id, user_id, last_read_at, recipient_ids)

    async def _attach_attachment_urls(self, message: MessageDTO) -> None:
        if not message.attachment:
            return

        if message.attachment.kind == "file":
            path = f"/api/v1/messages/{message.id}/attachment"
            message.attachment.url = self.url_signer.sign(path)
            if message.attachment.preview_key:
                message.attachment.preview_url = self.url_signer.sign(
                    path, extra={"preview": "true"}
                )

    def _apply_reply_to(self, message: MessageDTO, original_msg: MessageDTO | None) -> None:
        if not message.is_reply:
            return

        if not message.reply_to_id:
            message.reply_to = ReplyToDTO(deleted=True)
            return

        if not original_msg:
            logger.info(
                "reply_to_deleted_message",
                extra={"message_id": message.id, "reply_to_id": message.reply_to_id},
            )
            message.reply_to = ReplyToDTO(deleted=True)
        else:
            text_preview = original_msg.text
            if text_preview and len(text_preview) > 50:
                text_preview = text_preview[:50] + "..."

            message.reply_to = ReplyToDTO(
                message_id=original_msg.id,
                sender_id=original_msg.sender_id,
                text_preview=text_preview,
                deleted=False,
            )

    async def _populate_reply_to(self, message: MessageDTO) -> None:
        if not message.is_reply:
            return

        if not message.reply_to_id:
            self._apply_reply_to(message, None)
            return

        original_msg = await self.repo.get_by_id(message.reply_to_id)
        self._apply_reply_to(message, original_msg)

    async def _populate_status(
        self, message: MessageDTO, current_user_id: str, membership: MembershipDTO
    ) -> None:
        if message.sender_id != current_user_id:
            message.status = None
            return

        max_other_read = None
        for member in membership.members:
            if member.user_id != message.sender_id and member.last_read_at:
                if max_other_read is None or member.last_read_at > max_other_read:
                    max_other_read = member.last_read_at

        if max_other_read and max_other_read >= message.created_at:
            message.status = "read"
        else:
            message.status = "sent"
