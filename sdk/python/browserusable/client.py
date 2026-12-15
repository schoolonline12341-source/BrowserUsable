"""Zero-dependency Python SDK for BrowserUsable REST API (/api/v1)."""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional


class BrowserUsable:
    """Client for a local or self-hosted BrowserUsable server."""

    def __init__(
        self,
        api_url: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: float = 60.0,
    ) -> None:
        self.api_url = (
            api_url
            or os.environ.get("BROWSERUSABLE_API_URL")
            or "http://localhost:3002"
        ).rstrip("/")
        self.api_key = api_key or os.environ.get("BROWSERUSABLE_API_KEY")
        self.timeout = timeout

    def _request(
        self, method: str, path: str, body: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        url = f"{self.api_url}{path}"
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(err_body)
                msg = parsed.get("error", err_body)
            except json.JSONDecodeError:
                msg = err_body
            raise RuntimeError(f"HTTP {exc.code}: {msg}") from exc

    def scrape(self, url: str, **options: Any) -> Dict[str, Any]:
        res = self._request("POST", "/api/v1/scrape", {"url": url, **options})
        return res.get("data", res)

    def map(self, url: str, **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/map", {"url": url, **options})

    def start_crawl(self, url: str, **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/crawl", {"url": url, **options})

    def get_crawl_status(self, job_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/api/v1/crawl/{job_id}")

    def cancel_crawl(self, job_id: str) -> Dict[str, Any]:
        return self._request("DELETE", f"/api/v1/crawl/{job_id}")

    def crawl(
        self, url: str, poll_interval: float = 0.5, **options: Any
    ) -> Dict[str, Any]:
        started = self.start_crawl(url, **options)
        job_id = started["id"]
        while True:
            status = self.get_crawl_status(job_id)
            if status.get("status") in ("completed", "failed", "cancelled"):
                return status
            time.sleep(poll_interval)

    def batch(
        self, urls: List[str], poll_interval: float = 0.4, **options: Any
    ) -> Dict[str, Any]:
        started = self._request("POST", "/api/v1/batch", {"urls": urls, **options})
        job_id = started["id"]
        while True:
            status = self._request("GET", f"/api/v1/batch/{job_id}")
            if status.get("status") in ("completed", "failed", "cancelled"):
                return status
            time.sleep(poll_interval)

    def search(self, query: str, **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/search", {"query": query, **options})

    def parse(self, **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/parse", options)

    def extract(self, urls: List[str], **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/extract", {"urls": urls, **options})

    def agent(
        self, prompt: str, wait: bool = True, poll_interval: float = 0.5, **options: Any
    ) -> Dict[str, Any]:
        started = self._request("POST", "/api/v1/agent", {"prompt": prompt, **options})
        if not wait:
            return started
        job_id = started["id"]
        while True:
            status = self._request("GET", f"/api/v1/agent/{job_id}")
            if status.get("status") in ("completed", "failed", "cancelled"):
                return status
            time.sleep(poll_interval)

    def session(self, target: str, **options: Any) -> Dict[str, Any]:
        if target.startswith(("http://", "https://")):
            return self._request("POST", "/api/v1/session", {"url": target, **options})
        return self._request("POST", f"/api/v1/session/{target}", options)

    def close_session(self, session_id: str) -> Dict[str, Any]:
        return self._request("DELETE", f"/api/v1/session/{session_id}")

    def list_profiles(self) -> Dict[str, Any]:
        return self._request("GET", "/api/v1/profiles")

    def delete_profile(self, name: str) -> Dict[str, Any]:
        encoded = urllib.parse.quote(name, safe="")
        return self._request("DELETE", f"/api/v1/profiles/{encoded}")

    def developer_search(self, query: str, limit: int = 12) -> Dict[str, Any]:
        return self._request(
            "POST", "/api/v1/sources/developer", {"query": query, "limit": limit}
        )

    def gov_search(self, query: str, limit: int = 10) -> Dict[str, Any]:
        return self._request(
            "POST", "/api/v1/sources/gov", {"query": query, "limit": limit}
        )

    def search_papers(self, query: str, limit: int = 10) -> Dict[str, Any]:
        return self._request(
            "POST", "/api/v1/sources/papers", {"query": query, "limit": limit}
        )

    def lookup_protein(self, query: str) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/sources/protein", {"query": query})

    def create_monitor(self, **options: Any) -> Dict[str, Any]:
        return self._request("POST", "/api/v1/monitors", options)

    def list_monitors(self) -> Dict[str, Any]:
        return self._request("GET", "/api/v1/monitors")

    def run_monitor(self, monitor_id: str) -> Dict[str, Any]:
        return self._request("POST", f"/api/v1/monitors/{monitor_id}/run")

    def get_usage(self) -> Dict[str, Any]:
        return self._request("GET", "/api/v1/usage")
