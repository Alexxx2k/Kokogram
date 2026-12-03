from messages.app.ports.gif_client import GifClient


class MockGifClient(GifClient):
    async def check_gif(self, url: str) -> dict:
        return {"valid": True, "reason": None}
