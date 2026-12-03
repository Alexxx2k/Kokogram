class MockGifClient:
    async def check_gif(self, url: str) -> dict:
        return {"valid": True, "reason": None}
