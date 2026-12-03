import logging

from messages.app.ports.file_storage import FileStorage
from messages.app.ports.recent_messages_cache import RecentMessagesCache

logger = logging.getLogger("messages")


class ChatCleanupService:
    def __init__(self, file_storage: FileStorage, recent_cache: RecentMessagesCache):
        self.file_storage = file_storage
        self.recent_cache = recent_cache

    async def handle_chat_deleted(self, event_payload: dict) -> None:
        chat_id = event_payload.get("chat_id")
        if not chat_id:
            logger.warning("chat_deleted_no_chat_id")
            return

        logger.info("chat_cleanup_started", extra={"chat_id": chat_id})

        prefix = f"chats/{chat_id}/"
        await self.file_storage.delete_prefix(prefix)

        await self.recent_cache.invalidate(chat_id)

        logger.info("chat_cleanup_finished", extra={"chat_id": chat_id})
