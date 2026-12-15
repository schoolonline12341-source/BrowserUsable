import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from browserusable import BrowserUsable, Firecrawl, FirecrawlApp


class MockHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/v2/team/credit-usage":
            self._send(200, {"costUsd": 0, "remainingCredits": "unlimited"})
        elif self.path == "/v2/crawl/job-1":
            self._send(200, {"id": "job-1", "status": "completed", "completed": 2})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        data = json.loads(self.rfile.read(length) or b"{}")
        if self.path == "/v2/scrape":
            self._send(200, {"success": True, "data": {"markdown": f"# {data['url']}"}})
        elif self.path == "/v2/crawl":
            self._send(200, {"success": True, "id": "job-1"})
        elif self.path == "/v2/search":
            self._send(200, {"success": True, "query": data["query"], "data": {"web": []}})
        else:
            self._send(404, {"error": "not found"})


class TestPythonSdk(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), MockHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_aliases_and_endpoints(self):
        self.assertIs(Firecrawl, BrowserUsable)
        self.assertIs(FirecrawlApp, BrowserUsable)
        app = Firecrawl(api_url=f"http://127.0.0.1:{self.port}")
        doc = app.scrape("https://example.com")
        self.assertEqual(doc["markdown"], "# https://example.com")
        crawl = app.crawl("https://example.com", poll_interval=0.01)
        self.assertEqual(crawl["status"], "completed")
        usage = app.get_usage()
        self.assertEqual(usage["remainingCredits"], "unlimited")
        self.assertEqual(usage["costUsd"], 0)


if __name__ == "__main__":
    unittest.main()
