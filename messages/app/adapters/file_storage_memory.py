class MemoryFileStorage:
    def __init__(self) -> None:
        self._files: dict[str, bytes] = {}

    async def upload(self, key: str, data: bytes, content_type: str) -> None:
        self._files[key] = data

    async def download(self, key: str) -> bytes | None:
        return self._files.get(key)

    async def delete_prefix(self, prefix: str) -> None:
        keys_to_delete = [key for key in self._files if key.startswith(prefix)]
        for key in keys_to_delete:
            del self._files[key]
