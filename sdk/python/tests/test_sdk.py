import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from browserusable import BrowserUsable


class MockHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send(self, code, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/api/v1/usage":
            self._send(200, {"costUsd": 0, "quotaMode": "unlimited"})
            return
        if self.path == "/api/v1/profiles":
            self._send(200, {"success": True, "profiles": []})
            return
        if self.path == "/api/v1/crawl/job-1":
            self._send(200, {"id": "job-1", "status": "completed", "data": []})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        if self.path == "/api/v1/scrape":
            self._send(200, {"success": True, "data": {"markdown": f"# {body['url']}"}})
            return
        if self.path == "/api/v1/crawl":
            self._send(200, {"success": True, "id": "job-1"})
            return
        if self.path == "/api/v1/map":
            self._send(200, {"success": True, "links": [{"url": body["url"]}]})
            return
        if self.path == "/api/v1/session":
            self._send(200, {"success": True, "sessionId": "sess-1", "url": body["url"]})
            return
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

    def test_client_endpoints(self):
        app = BrowserUsable(api_url=f"http://127.0.0.1:{self.port}")
        doc = app.scrape("https://example.com", formats=["markdown"])
        self.assertEqual(doc["markdown"], "# https://example.com")
        crawl = app.crawl("https://example.com", poll_interval=0.05)
        self.assertEqual(crawl["status"], "completed")
        mapped = app.map("https://example.com")
        self.assertEqual(len(mapped["links"]), 1)
        sess = app.session("https://example.com")
        self.assertEqual(sess["sessionId"], "sess-1")
        profiles = app.list_profiles()
        self.assertEqual(profiles["profiles"], [])
        usage = app.get_usage()
        self.assertEqual(usage["quotaMode"], "unlimited")
        self.assertEqual(usage["costUsd"], 0)


if __name__ == "__main__":
    unittest.main()
