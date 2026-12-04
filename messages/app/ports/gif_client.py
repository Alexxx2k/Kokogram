from typing import Protocol


class GifClient(Protocol):
    async def check_gif(self, url: str) -> dict: ...
