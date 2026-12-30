"""Offline tuple and body tests. No TCP, production data, credentials or TLS files needed."""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("relay", pathlib.Path(__file__).with_name("relay.py"))
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
CHAT = "/v1/chat/completions"
SEARCH = "/v1/search"


def body(**updates):
    return {"model": "auto:weiban-free", "stream": True,
            "messages": [{"role": "user", "content": "hello"}],
            "max_tokens": 4096, "reasoning_effort": "none", **updates}


def search(**updates):
    return {"query": "Shanghai", "topic": "general", "max_results": 5,
            "engine": "parallel-search", "include_answer": False, **updates}


class Offline(unittest.TestCase):
    def test_endpoints(self):
        self.assertEqual(relay.ALLOWED, {CHAT: "POST", SEARCH: "POST", "/v1/models": "GET"})

    def test_chat(self):
        self.assertTrue(relay.validate(CHAT, body()))
        self.assertTrue(relay.validate(CHAT, body(response_format={"type": "json_object"})))
        for patch in (dict(model="auto"), dict(stream=False), dict(reasoning_effort="high"),
                      dict(max_tokens=4097), dict(max_tokens=-1), dict(max_tokens=True),
                      dict(tools=[]), dict(messages=[]), dict(extra_url="https://example.org"),
                      dict(messages=[{"role":"system","content":"1"},{"role":"system","content":"2"}])):
            self.assertFalse(relay.validate(CHAT, body(**patch)))

    def test_pictures(self):
        for count, role, url, valid in (
            (4, "user", "data:image/png;base64,AAAA", True),
            (1, "assistant", "data:image/jpeg;base64,AAAA", False),
            (5, "user", "data:image/webp;base64,AAAA", False),
            (1, "user", "https://example.org/photo.jpg", False),
            (1, "user", "data:text/html;base64,AAAA", False),
        ):
            messages = [{"role":role,"content":[{"type":"image_url","image_url":{"url":url}}]*count}]
            self.assertEqual(relay.validate(CHAT, body(messages=messages)), valid)

    def test_search(self):
        self.assertTrue(relay.validate(SEARCH, search()))
        self.assertTrue(relay.validate(SEARCH, search(engine="keenable-search", topic="news")))
        for patch in (dict(engine="auto"), dict(max_results=11), dict(max_results=True),
                      dict(include_answer=True), dict(query="x"*129), dict(query=""),dict(extra=1)):
            self.assertFalse(relay.validate(SEARCH, search(**patch)))


if __name__ == "__main__":
    unittest.main()
