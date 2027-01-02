import os
import shutil
import tempfile
import unittest
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from bloodwright import find_native_binary, get_native_platform, launch_native


CHROME = os.environ.get("BLOODWRIGHT_TEST_CHROME")
BINARY = os.environ.get("BLOODWRIGHT_TEST_NATIVE_CLI") or find_native_binary()


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/form")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"""<!doctype html><title>Agent form</title>
          <input aria-label="Name">
          <button onclick="out.textContent = document.querySelector('input').value">Save</button>
          <p id="out"></p>""")

    def log_message(self, *_args):
        pass


@unittest.skipUnless(CHROME, "Set BLOODWRIGHT_TEST_CHROME for live Chrome tests")
class NativeDriverTests(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.addCleanup(server.server_close)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"
        root = Path(self.enter_directory())
        self.package_dir = root / "python" / "bloodwright"
        self.package_dir.mkdir(parents=True)
        for mock in (
            patch("bloodwright.native._PACKAGE_DIR", self.package_dir),
            patch.dict(os.environ, {"BLOODWRIGHT_NATIVE": "", "BLOODWRIGHT_NATIVE_BIN": ""}),
        ):
            mock.start()
            self.addCleanup(mock.stop)

    def enter_directory(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return directory.name

    def check_workflow(self, backend, launch=launch_native):
        with launch(executable_path=CHROME) as browser:
            self.assertEqual(browser.backend, backend)
            first = browser.new_context()
            second = browser.new_context()
            a = first.new_page()
            b = second.new_page()
            c = first.new_page()
            self.assertEqual(a.url, "about:blank")
            self.assertEqual(a.goto(self.url + "/redirect", timeout=5000)["status"], 200)
            b.goto(self.url + "/b", timeout=5000)
            c.goto(self.url + "/c", timeout=5000)
            self.assertEqual(a.url, self.url + "/form")
            self.assertEqual(b.url, self.url + "/b")
            self.assertEqual(a.title(), "Agent form")
            self.assertEqual(a.text_content("#out"), "")
            a.fill("input", "Ada λ")
            b.fill("input", "Grace")
            a.click("button", force=True)
            b.click("button")
            self.assertEqual(a.text_content("#out"), "Ada λ")
            self.assertEqual(b.text_content("#out"), "Grace")
            self.assertIn('- button "Save"', a.aria_snapshot("button"))
            a.evaluate("localStorage.setItem('shared', 'yes')")
            self.assertEqual(c.evaluate("localStorage.getItem('shared')"), "yes")
            self.assertIsNone(b.evaluate("localStorage.getItem('shared')"))
            self.assertEqual(a.evaluate("Promise.resolve({answer: 42})"), {"answer": 42})
            with self.assertRaisesRegex(RuntimeError, "page error"):
                a.evaluate("throw new Error('page error')")
            with self.assertRaisesRegex((RuntimeError, TimeoutError), "Timeout 50ms exceeded"):
                a.text_content("#missing", timeout=50)
            with self.assertRaisesRegex(ValueError, "non-negative integer"):
                a.click("button", timeout=-1)
            self.assertIsNone(a.goto(self.url + "/form#hash", timeout=5000))
            self.assertEqual(a.url, self.url + "/form#hash")
            a.close()
            a.close()
            with self.assertRaisesRegex(ConnectionError, "Page is closed"):
                a.title()
            self.assertEqual(c.title(), "Agent form")
            first.close()
            with self.assertRaisesRegex(ConnectionError, "Page is closed"):
                c.title()
            with self.assertRaisesRegex(ConnectionError, "Context is closed"):
                first.new_page()
            self.assertEqual(b.title(), "Agent form")
        browser.close()
        with self.assertRaisesRegex(ConnectionError, "Browser is closed"):
            browser.new_context()

    @unittest.skipUnless(BINARY, "Build the Blood driver or set BLOODWRIGHT_TEST_NATIVE_CLI")
    def test_bundled_native_driver_shares_chrome(self):
        name = "bloodwright.exe" if os.name == "nt" else "bloodwright"
        binary = self.package_dir / "_native" / get_native_platform() / name
        binary.parent.mkdir(parents=True)
        shutil.copy2(BINARY, binary)
        with patch("bloodwright.native_driver._supports_native_bundle", return_value=True):
            self.check_workflow("native")
        with patch("bloodwright.native_driver._supports_native_bundle", return_value=False):
            self.check_workflow("direct")

    @unittest.skipUnless(BINARY, "Build the Blood driver or set BLOODWRIGHT_TEST_NATIVE_CLI")
    def test_override_and_opt_outs(self):
        with patch.dict(os.environ, {"BLOODWRIGHT_NATIVE_BIN": str(Path(BINARY).resolve())}):
            self.check_workflow("native")
            self.check_workflow("direct", partial(launch_native, native=False))
            with patch.dict(os.environ, {"BLOODWRIGHT_NATIVE": "0"}):
                self.check_workflow("direct")

    def test_unavailable_binary_falls_back(self):
        self.check_workflow("direct")
