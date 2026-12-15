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
            self._send(200, {"success": True, "profiles": [{"name": "qa"}]})
            return
        if self.path == "/api/v1/monitors":
            self._send(200, {"success": True, "monitors": []})
            return
        if self.path == "/api/v1/crawl/job-1":
            self._send(200, {"id": "job-1", "status": "completed", "data": []})
            return
        if self.path == "/api/v1/batch/batch-1":
            self._send(200, {"id": "batch-1", "status": "completed", "completed": 2})
            return
        self._send(404, {"error": "not found"})

    def do_DELETE(self):
        if self.path == "/api/v1/session/sess-1":
            self._send(200, {"success": True, "sessionId": "sess-1"})
            return
        if self.path == "/api/v1/profiles/qa":
            self._send(200, {"success": True, "name": "qa"})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        if self.path == "/api/v1/scrape":
            if body["url"] == "https://blocked.invalid":
                self._send(400, {"success": False, "error": "Blocked by domain policy"})
                return
            self._send(200, {"success": True, "data": {"markdown": f"# {body['url']}"}})
            return
        if self.path == "/api/v1/batch":
            self._send(200, {"success": True, "id": "batch-1"})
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
        if self.path == "/api/v1/session/sess-1":
            self._send(200, {"success": True, "sessionId": "sess-1", "actionsExecuted": body.get("actions", [])})
            return
        if self.path == "/api/v1/sources/developer":
            self._send(200, {"success": True, "results": [{"title": body["query"]}]})
            return
        if self.path == "/api/v1/sources/papers":
            self._send(200, {"success": True, "papers": [{"title": body["query"]}]})
            return
        if self.path == "/api/v1/monitors":
            self._send(201, {"success": True, "monitor": {"id": "mon-1", "url": body["url"]}})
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

    def setUp(self):
        self.app = BrowserUsable(api_url=f"http://127.0.0.1:{self.port}")

    def test_core_endpoints(self):
        doc = self.app.scrape("https://example.com", formats=["markdown"])
        self.assertEqual(doc["markdown"], "# https://example.com")
        batch = self.app.batch(["https://a.example", "https://b.example"], poll_interval=0.05)
        self.assertEqual(batch["completed"], 2)
        crawl = self.app.crawl("https://example.com", poll_interval=0.05)
        self.assertEqual(crawl["status"], "completed")
        mapped = self.app.map("https://example.com")
        self.assertEqual(len(mapped["links"]), 1)

    def test_session_and_profiles_lifecycle(self):
        sess = self.app.session("https://example.com")
        self.assertEqual(sess["sessionId"], "sess-1")
        cont = self.app.session("sess-1", actions=[{"type": "click", "index": 1}])
        self.assertEqual(len(cont["actionsExecuted"]), 1)
        self.assertTrue(self.app.close_session("sess-1")["success"])
        self.assertEqual(self.app.list_profiles()["profiles"][0]["name"], "qa")
        self.assertTrue(self.app.delete_profile("qa")["success"])

    def test_sources_monitors_usage_and_errors(self):
        dev = self.app.developer_search("mcp")
        self.assertEqual(dev["results"][0]["title"], "mcp")
        papers = self.app.search_papers("rag")
        self.assertEqual(papers["papers"][0]["title"], "rag")
        mon = self.app.create_monitor(url="https://example.com")
        self.assertEqual(mon["monitor"]["id"], "mon-1")
        self.assertEqual(self.app.list_monitors()["monitors"], [])
        usage = self.app.get_usage()
        self.assertEqual(usage["quotaMode"], "unlimited")
        self.assertEqual(usage["costUsd"], 0)
        with self.assertRaisesRegex(RuntimeError, "HTTP 400: Blocked by domain policy"):
            self.app.scrape("https://blocked.invalid")


if __name__ == "__main__":
    unittest.main()
