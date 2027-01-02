import asyncio
import base64
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import warnings
from pathlib import Path
from urllib.parse import urlsplit
from unittest.mock import Mock, patch

from bloodwright import CDPClient, CDPError, connect_direct, launch_direct
from bloodwright.async_api import async_playwright
from bloodwright.cdp import _WebSocket, _websocket_url
from bloodwright.launcher import (
    _spawn, _stderr_endpoint, discover_browser, launch_args, launch_browser, pipe_launch_options,
)
from bloodwright.linux_sandbox import sandbox_failed, sandbox_launch
from bloodwright.sync_api import sync_playwright


CHROME = os.environ.get("BLOODWRIGHT_TEST_CHROME")
BIDI = os.environ.get("BLOODWRIGHT_TEST_BIDI")
PLAYWRIGHT_DISABLED = (
    "--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,"
    "HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,SuppressFullscreenFromUnfocusedView,"
    "ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,OptimizationHints,"
    "NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,TcpPortRandomizationWin,msForceBrowserSignIn,"
    "msEdgeUpdateLaunchServicesPreferredVersion"
)
CHROME_OPTIONS = {"engine": "chromium", "executable_path": CHROME, "timeout": 30_000}
CLIP = Path(__file__).resolve().parents[2] / "packages/bloodwright/test/fixtures/clip.webm"


def profile_argument(pid):
    if sys.platform != "linux":
        return None
    argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\x00")
    return next(arg for arg in argv if arg.startswith(b"--user-data-dir="))


class BrowserProcessChecks:
    def assert_exited(self, pid, profile):
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        if profile is None:
            return
        for entry in Path("/proc").glob("[0-9]*/cmdline"):
            try:
                cmdline = entry.read_bytes()
            except (ProcessLookupError, FileNotFoundError, PermissionError):
                continue
            self.assertNotIn(profile, cmdline.split(b"\x00"), "a browser worker is still using the profile")


class LauncherTests(unittest.TestCase):
    def test_sanitizes_inherited_environment_for_both_launchers(self):
        preserved = {
            "DISPLAY": ":99", "LANG": "C.UTF-8", "PATH": "/bin", "HTTP_PROXY": "http://example.org",
            "XDG_RUNTIME_DIR": "/tmp/runtime", "CHROME_LOG_FILE": "/tmp/chrome.log",
        }
        sensitive = {
            name: "inherited-fixture" for name in (
                "APP_TOKEN", "API_KEY", "APP_PASSWORD", "APP_PASSWD", "APP_AUTH", "APP_PRIVATE",
                "APP_COOKIE", "APP_SESSION_ID", "GOOGLE_APPLICATION_CREDENTIALS", "AWS_REGION", "OPENAI_ORG",
                "ANTHROPIC_MODEL", "GEMINI_MODEL", "GITHUB_ACTOR", "GH_TOKEN", "NPM_TOKEN",
                "PYPI_USERNAME", "DATABASE_URL", "APP_SECRET",
            )
        }
        overrides = {"APP_TOKEN": "explicit-fixture", "LANG": "C"}
        expected = {**preserved, **overrides}
        with patch.dict(os.environ, {**preserved, **sensitive}, clear=True):
            self.assertEqual(pipe_launch_options("/fixture/chrome")["env"], preserved)
            self.assertEqual(pipe_launch_options("/fixture/chrome", env=overrides)["env"], expected)
            with patch("bloodwright.launcher.discover_browser", return_value=("/fixture/chrome", "chromium")), \
                 patch("bloodwright.launcher._spawn", side_effect=OSError("fixture")) as spawn:
                with self.assertRaisesRegex(OSError, "fixture"):
                    launch_browser(env=overrides)
                self.assertEqual(spawn.call_args.kwargs["env"], expected)
            self.assertEqual(dict(os.environ), {**preserved, **sensitive})

    def test_discovery_priority_overrides_and_missing_binaries(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, clear=True):
            blood, chrome = (Path(directory) / name for name in ("blood-browser", "google-chrome"))
            for file in (blood, chrome):
                file.touch(mode=0o700)
            env = {"PATH": directory}
            self.assertEqual(discover_browser(env=env), (str(blood), "blood"))
            self.assertEqual(discover_browser(engine="chromium", env=env), (str(chrome), "chromium"))
            self.assertEqual(discover_browser(env={**env, "BLOODWRIGHT_BROWSER_PATH": str(chrome)}),
                             (str(chrome), "chromium"))
            self.assertEqual(discover_browser(executable_path=blood, env={**env, "BLOODWRIGHT_BROWSER_PATH": str(chrome)}),
                             (str(blood), "blood"))
            with self.assertRaisesRegex(FileNotFoundError, "not executable"):
                discover_browser(executable_path=Path(directory) / "missing", env=env)
            with self.assertRaisesRegex(FileNotFoundError, "No supported browser"):
                discover_browser()
            with self.assertRaisesRegex(FileNotFoundError, "No supported browser"):
                discover_browser(env={"PATH": os.path.relpath(directory)})
            with self.assertRaisesRegex(ValueError, "Unknown browser engine"):
                discover_browser(engine="unknown")

    @unittest.skipUnless(os.name == "posix", "Blood Browser home discovery is POSIX-only")
    def test_discovery_finds_home_blood_browser_without_a_path_override(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, clear=True):
            blood = Path(directory) / ".local" / "bin" / "blood-browser"
            blood.parent.mkdir(parents=True)
            env = {"HOME": directory}
            with self.assertRaisesRegex(FileNotFoundError, "No supported browser"):
                discover_browser(env=env)
            blood.touch(mode=0o700)
            self.assertEqual(discover_browser(env=env), (str(blood), "blood"))
            for key in ("PATH", "Path"):
                with self.subTest(key=key), self.assertRaisesRegex(FileNotFoundError, "No supported browser"):
                    discover_browser(env={**env, key: ""})
            with self.assertRaisesRegex(FileNotFoundError, "No supported browser"):
                discover_browser(engine="chromium", env=env)

    def test_launch_flags_and_conflicts(self):
        chrome = launch_args("chromium", "/tmp/profile", args=["--window-size=800,600"])
        self.assertIn("--remote-debugging-port=0", chrome)
        self.assertIn("--remote-debugging-address=127.0.0.1", chrome)
        self.assertIn("--headless=new", chrome)
        self.assertIn("--disable-background-networking", chrome)
        self.assertIn("--window-size=800,600", chrome)
        self.assertNotIn("--headless=new", launch_args("chromium", "/tmp/profile", headless=False))
        self.assertNotIn("--disable-background-networking", launch_args("chromium", "/tmp/profile", low_memory=False))
        self.assertNotIn("--disable-background-networking", launch_args("blood", "/tmp/profile"))
        self.assertIn("--no-startup-window", chrome)
        self.assertNotIn("about:blank", chrome)
        for arg in ("https://example.com", "about:blank", "--app=https://example.com"):
            with self.subTest(arg=arg):
                self.assertNotIn("--no-startup-window", launch_args("chromium", "/tmp/profile", args=[arg]))
        self.assertEqual(launch_args("blood", "/tmp/profile")[-1], "about:blank")
        with self.assertRaisesRegex(ValueError, "only supports headless"):
            launch_args("blood", "/tmp/profile", headless=False)
        with self.assertRaisesRegex(ValueError, "override"):
            launch_args("chromium", "/tmp/profile", args=["--remote-debugging-port=9222"])
        for flag in ("-user-data-dir", " /HEADLESS ", "--remote-allow-origins"):
            with self.subTest(flag=flag), self.assertRaisesRegex(ValueError, "override"):
                launch_args("chromium", "/tmp/profile", args=[flag])

    def test_media_flags_are_opt_in(self):
        flags = {"--autoplay-policy=no-user-gesture-required", "--mute-audio"}
        self.assertFalse(flags & set(launch_args("chromium", "/tmp/profile")))
        self.assertTrue(flags <= set(launch_args("chromium", "/tmp/profile", autoplay=True, mute_audio=True)))
        self.assertFalse(flags & set(launch_args("blood", "/tmp/profile", autoplay=True, mute_audio=True)))

    def test_feature_switches_are_passed_once(self):
        def switches(flags, kind):
            return [flag for flag in flags if flag.startswith(f"--{kind}-features=")]

        flags = launch_args("chromium", "/tmp/profile",
                            args=["--enable-features=Caller,WebUIOmniboxPopup", "--disable-features=Translate"])
        [enabled] = switches(flags, "enable")
        self.assertRegex(enabled, r"CDPScreenshotNewSurface.*Caller,WebUIOmniboxPopup$")
        self.assertEqual(switches(flags, "disable"), [PLAYWRIGHT_DISABLED + ",WebUIOmniboxAimPopup,Translate"])
        stock = launch_args("chromium", "/tmp/profile", low_memory=False)
        self.assertEqual(switches(stock, "enable"),
                         ["--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies"])
        self.assertEqual(switches(stock, "disable"), [PLAYWRIGHT_DISABLED])

    def test_features_match_by_name_with_trials_or_parameters(self):
        flags = launch_args("chromium", "/tmp/profile", args=[
            "--enable-features=WebUIOmniboxPopup:param/val,Caller:a/1,CDPScreenshotNewSurface<Trial",
            "--enable-features=Caller<Study.Group:a/2",
            "--disable-features=Translate<Trial,Translate",
        ])
        network = "NetworkServiceInProcess2," if sys.platform.startswith("linux") else ""
        self.assertEqual([flag for flag in flags if "-features=" in flag], [
            f"--enable-features=CDPScreenshotNewSurface<Trial,SkipListAccountsWithoutGaiaCookies,{network}"
            "WebUIOmniboxPopup:param/val,"
            "Caller<Study.Group:a/2",
            PLAYWRIGHT_DISABLED + ",WebUIOmniboxAimPopup,Translate",
        ])

    def test_feature_overrides_in_direct_and_pipe_launches(self):
        def features(flags):
            return [flag for flag in flags if flag.startswith(("--enable-features=", "--disable-features="))]

        defaults = launch_args("chromium", "/tmp/profile")
        enabled, disabled = features(defaults)
        cases = [
            (["--disable-features=CDPScreenshotNewSurface"],
             enabled.replace("CDPScreenshotNewSurface,", ""), disabled + ",CDPScreenshotNewSurface"),
            (["--enable-features=MediaRouter"],
             enabled + ",MediaRouter", disabled.replace(",MediaRouter,", ",")),
            (["--enable-features=Foo", "--disable-features=Foo"], enabled, disabled + ",Foo"),
            (["--disable-features=Foo", "--enable-features=Foo"], enabled + ",Foo", disabled),
            (["--enable-features=Foo,Bar,Bar", "--disable-features=Foo<Trial,Baz",
              "--enable-features=Baz:a/1,Bar<Study:b/2", "--disable-features=Foo:c/3"],
             enabled + ",Bar<Study:b/2,Baz:a/1", disabled + ",Foo:c/3"),
            (["--enable-features=Foo,Bar", "--disable-features=Foo", "--enable-features=Foo<Trial"],
             enabled + ",Foo<Trial,Bar", disabled),
            (["--enable-features=", "--disable-features=,,"], enabled, disabled),
        ]
        for switches, want_enabled, want_disabled in cases:
            with self.subTest(switches=switches):
                args = ["--first", *switches, "--last"]
                direct = launch_args("chromium", "/tmp/profile", args=args)
                pipe = pipe_launch_options("/fixture/chrome", args=args)
                for flags in (direct, pipe["args"]):
                    self.assertEqual(features(flags), [want_enabled, want_disabled])
                    self.assertEqual(flags[-2:], ["--first", "--last"])
                self.assertTrue(pipe["chromium_sandbox"])

    def test_pipe_launch_leaves_transport_profile_and_headless_to_playwright(self):
        options = pipe_launch_options("/usr/bin/chrome", env={"A": "1"}, timeout=5000)
        self.assertFalse([flag for flag in options["args"]
                          if flag.startswith(("--remote-debugging", "--user-data-dir", "--headless"))])
        self.assertIn("--disable-renderer-backgrounding", options["args"])
        self.assertEqual(options["ignore_default_args"], ["--mute-audio"])
        self.assertEqual(pipe_launch_options("/usr/bin/chrome", mute_audio=True)["ignore_default_args"], [])
        self.assertEqual(pipe_launch_options("/usr/bin/chrome", mute_audio=True, low_memory=False)["ignore_default_args"],
                         ["--disable-back-forward-cache"])
        self.assertTrue(options["chromium_sandbox"])
        self.assertEqual((options["env"]["A"], options["timeout"]), ("1", 5000))

    def test_headless_shell_is_the_last_resort(self):
        with tempfile.TemporaryDirectory() as cache:
            env = {"PATH": "", "HOME": cache, "PLAYWRIGHT_BROWSERS_PATH": cache}
            for revision, complete in ((9, True), (10, True), (11, False)):
                install = Path(cache, f"chromium_headless_shell-{revision}")
                shell = install / "chrome-headless-shell-linux64" / "chrome-headless-shell"
                shell.parent.mkdir(parents=True)
                shell.touch(mode=0o700)
                if complete:
                    (install / "INSTALLATION_COMPLETE").touch()
            found, engine = discover_browser(env=env, headless=True)
            self.assertEqual((Path(found).parents[1].name, engine), ("chromium_headless_shell-10", "chromium"))
            for options in ({"headless": False}, {"headless": True, "engine": "blood"}):
                with self.assertRaises(FileNotFoundError):
                    discover_browser(env=env, **options)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux sandbox")
    def test_sandbox_is_only_given_up_where_it_cannot_start(self):
        shell = "/fixture/chrome-headless-shell"
        helper = (True, ["--disable-namespace-sandbox"], {"CHROME_DEVEL_SANDBOX": "/helper"})
        on, off = (True, [], {}), (False, [], {})
        # What the system does, then what the downloaded shell and an installed browser need.
        cases = [
            ({}, on, on),
            ({"_needs_approval": True, "_find_helper": "/helper"}, helper, on),
            ({"_needs_approval": True, "_approved": True}, on, on),
            ({"_needs_approval": True}, off, on),
            ({"_limited": True, "_can_create_namespace": True}, on, on),
            ({"_limited": True, "_can_create_namespace": False}, off, off),
            ({"_limited": True, "_can_create_namespace": False, "_can_run_helper": True}, off, on),
            ({"_limited": True, "_can_create_namespace": None}, on, on),
        ]
        defaults = {"_needs_approval": False, "_find_helper": None, "_approved": False, "_limited": False,
                    "_can_create_namespace": True, "_can_run_helper": False, "_is_program": True}
        for system, downloaded, installed in cases:
            with (self.subTest(system=system), warnings.catch_warnings(), patch("os.geteuid", return_value=1000),
                  patch.multiple("bloodwright.linux_sandbox",
                                 **{name: Mock(return_value=value) for name, value in {**defaults, **system}.items()})):
                warnings.simplefilter("ignore")
                self.assertEqual(sandbox_launch(shell), downloaded)
                self.assertEqual(sandbox_launch("/usr/bin/google-chrome"), installed)
                self.assertEqual(pipe_launch_options(shell)["chromium_sandbox"], downloaded[0])
                if downloaded == off:
                    for options in ({"optional": False}, {"chromium_sandbox": True}):
                        with self.assertRaisesRegex(RuntimeError, "blocks the browser's sandbox"):
                            sandbox_launch(shell, **options)
                self.assertEqual(sandbox_launch(shell, chromium_sandbox=False), off)
        with (patch("os.geteuid", return_value=1000), warnings.catch_warnings(),
              patch.multiple("bloodwright.linux_sandbox", _failed=set(), _reports_no_sandbox=Mock(return_value=True),
                             **{name: Mock(return_value=value) for name, value in defaults.items()})):
            warnings.simplefilter("ignore")
            self.assertEqual(sandbox_launch("/usr/bin/chromium"), on)
            self.assertFalse(sandbox_failed("/usr/bin/chromium", ["--no-sandbox"], None))
            self.assertTrue(sandbox_failed("/usr/bin/chromium", None, None))
            self.assertEqual(sandbox_launch("/usr/bin/chromium"), off)
        with patch("os.geteuid", return_value=0), warnings.catch_warnings():
            warnings.simplefilter("ignore")
            self.assertEqual(sandbox_launch("/usr/bin/google-chrome"), off)
            with self.assertRaisesRegex(RuntimeError, "does not work as root"):
                sandbox_launch("/usr/bin/google-chrome", chromium_sandbox=True)

    def test_playwright_automation_switches(self):
        headless = launch_args("chromium", "/tmp/profile")
        for flag in ("--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                     "--disable-backgrounding-occluded-windows", "--hide-scrollbars"):
            self.assertIn(flag, headless)
        headed = launch_args("chromium", "/tmp/profile", headless=False, low_memory=False)
        self.assertIn("--disable-renderer-backgrounding", headed)
        self.assertNotIn("--hide-scrollbars", headed)
        self.assertNotIn("--disable-renderer-backgrounding", launch_args("blood", "/tmp/profile"))

    def test_startup_failure(self):
        with self.assertRaisesRegex(RuntimeError, "exited .* before"):
            launch_direct(executable_path=sys.executable, timeout=3000)

    def test_stderr_endpoint_accepts_only_loopback_browser_websockets(self):
        self.assertEqual(
            _stderr_endpoint(b"DevTools listening on ws://localhost:9222/devtools/browser/example\r\n"),
            "ws://127.0.0.1:9222/devtools/browser/example",
        )
        for line in (
            b"unrelated browser log",
            b"DevTools listening on ws://0.0.0.0:9222/devtools/browser/example",
            b"DevTools listening on ws://127.0.0.1:0/devtools/browser/example",
            b"DevTools listening on ws://127.0.0.1:9222/devtools/page/example",
            b"DevTools listening on ws://127.0.0.1:9222/devtools/browser/",
            b"DevTools listening on ws://user@127.0.0.1:9222/devtools/browser/example",
            b"DevTools listening on \xff",
        ):
            with self.subTest(line=line):
                self.assertIsNone(_stderr_endpoint(line))

    @unittest.skipUnless(os.name == "posix", "Requires POSIX process groups")
    def test_close_stops_browser_child_after_non_exec_wrapper_exits(self):
        with tempfile.TemporaryDirectory() as directory:
            wrapper = Path(directory) / "browser-wrapper"
            child = Path(directory) / "browser-child.py"
            stopped = Path(directory) / "child-stopped"
            wrapper.write_text('#!/bin/sh\n"$BROWSER_PYTHON" "$BROWSER_CHILD" &\nwait "$!"\n')
            wrapper.chmod(0o700)
            child.write_text(
                "import os, pathlib, signal, sys\n"
                "def stop(*_):\n"
                "    pathlib.Path(os.environ['BROWSER_STOPPED']).touch()\n"
                "    sys.exit(0)\n"
                "signal.signal(signal.SIGTERM, stop)\n"
                "print('DevTools listening on ws://127.0.0.1:9222/devtools/browser/test',"
                " file=sys.stderr, flush=True)\n"
                "while True:\n"
                "    signal.pause()\n"
            )
            local = launch_browser(executable_path=wrapper, timeout=3000, env={
                "BROWSER_PYTHON": sys.executable, "BROWSER_CHILD": str(child), "BROWSER_STOPPED": str(stopped),
            })
            try:
                self.assertEqual(local.endpoint, "ws://127.0.0.1:9222/devtools/browser/test")
                local.process.terminate()
                local.process.wait(timeout=3)
                self.assertFalse(stopped.exists())
                local.close()
                self.assertTrue(stopped.exists(), "the orphaned browser child received SIGTERM")
            finally:
                try:
                    os.killpg(local.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                local.close()

    def test_rejects_invalid_cdp_urls(self):
        for url in ("", "file:///tmp/browser", "ws://user@localhost", "ws://localhost#fragment", "ws://localhost/a b"):
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, "Expected a CDP"):
                connect_direct(url)

    @patch("bloodwright.cdp.HTTPConnection")
    def test_direct_discovery_requires_same_authority_and_bounded_metadata(self, connection):
        response = connection.return_value.getresponse.return_value
        response.status = 200
        source = "http://localhost:9222"
        response.read.return_value = b'{"webSocketDebuggerUrl":"ws://localhost:9222/devtools/browser/test"}'
        self.assertEqual(_websocket_url(source, 1).port, 9222)
        response.read.return_value = b'{"webSocketDebuggerUrl":"ws://localhost:9223/devtools/browser/test"}'
        with self.assertRaisesRegex(ConnectionError, "different WebSocket host or port"):
            _websocket_url(source, 1)
        response.read.return_value = b" " * 65_537
        with self.assertRaisesRegex(ConnectionError, "too large"):
            _websocket_url(source, 1)


@unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "Requires fork and bash")
class DevToolsPipeTests(unittest.TestCase):
    def test_forked_children_do_not_hold_the_devtools_pipe(self):
        process, pipe = _spawn([shutil.which("true")], True)
        self.addCleanup(pipe.close)
        process.wait()
        fds = pipe.fds
        child = os.fork()
        if child == 0:
            code = 1
            try:
                held = 0
                for fd in fds:
                    try:
                        os.fstat(fd)
                        held += 1
                    except OSError:
                        pass
                # A stale handle must not close a new pipe that reuses its numbers.
                new_process, new_pipe = _spawn([shutil.which("true")], True)
                new_process.wait()
                pipe.close()
                for fd in new_pipe.fds:
                    os.fstat(fd)
                code = held if set(new_pipe.fds) & set(fds) else 3
            finally:
                os._exit(code)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 0)
        for fd in fds:
            os.fstat(fd)


class WebSocketTests(unittest.TestCase):
    def setUp(self):
        client, self.server = socket.socketpair()
        self.websocket = _WebSocket(client)
        self.addCleanup(client.close)
        self.addCleanup(self.server.close)

    def test_fragmented_text_and_ping(self):
        self.server.sendall(b"\x01\x03foo\x89\x01!\x80\x03bar")
        self.assertEqual(self.websocket.read_text(time.monotonic() + 1), b"foobar")
        self.server.settimeout(1)
        pong = self.server.recv(20)
        self.assertEqual(pong[:2], b"\x8a\x81")
        self.assertEqual(pong[2] ^ pong[6], ord("!"))

    def test_sent_payload_is_masked_for_every_length_remainder(self):
        self.server.settimeout(1)
        for size in range(9):
            with self.subTest(size=size):
                data = bytes(range(250, 250 - size, -1))
                self.websocket.send_text(data, time.monotonic() + 1)
                frame = self.server.recv(64)
                self.assertEqual(frame[:2], bytes([0x81, 0x80 | size]))
                mask, payload = frame[2:6], frame[6:]
                self.assertEqual(bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload)), data)

    def test_empty_text_and_invalid_server_frame(self):
        self.server.sendall(b"\x81\x00\x81\x80")
        self.assertEqual(self.websocket.read_text(time.monotonic() + 1), b"")
        with self.assertRaisesRegex(ConnectionError, "Invalid CDP WebSocket frame"):
            self.websocket.read_text(time.monotonic() + 1)


class EventQueueTests(unittest.TestCase):
    def test_counts_evictions_and_retains_latest_events(self):
        websocket = Mock(spec=_WebSocket)
        websocket.read_text.side_effect = [
            b'{"method":"Page.first"}',
            b'{"method":"Page.second"}',
            b'{"method":"Page.third"}',
            b'{"id":1,"result":{}}',
            b'{"method":"Page.fourth"}',
            b'{"id":2,"result":{}}',
        ]
        with CDPClient(websocket, 1, max_events=2) as client:
            self.assertEqual(client.dropped_events, 0)
            client.send("Page.enable")
            self.assertEqual([event["method"] for event in client.events], ["Page.second", "Page.third"])
            self.assertEqual(client.dropped_events, 1)
            client.events.popleft()
            client.send("Page.disable")
            self.assertEqual([event["method"] for event in client.events], ["Page.third", "Page.fourth"])
            self.assertEqual(client.dropped_events, 1)

    def test_zero_capacity_counts_every_event(self):
        websocket = Mock(spec=_WebSocket)
        websocket.read_text.side_effect = [b'{"method":"Page.first"}', b'{"id":1,"result":{}}']
        with CDPClient(websocket, 1, max_events=0) as client:
            client.send("Page.enable")
            self.assertFalse(client.events)
            self.assertEqual(client.dropped_events, 1)

    def test_rejects_negative_capacity_before_connecting(self):
        with self.assertRaisesRegex(ValueError, "max_events"):
            connect_direct("ws://127.0.0.1:9222", max_events=-1)


@unittest.skipUnless(BIDI, "Set BLOODWRIGHT_TEST_BIDI to a WebDriver BiDi browser for live BiDi tests")
class BidiTests(unittest.TestCase):
    def test_firefox_launches_a_webdriver_bidi_browser(self):
        with sync_playwright() as p:
            browser = p.firefox.launch(channel="moz-firefox", executable_path=BIDI)
            try:
                page = browser.new_page()
                page.set_content("<title>BiDi</title><input aria-label=Name>")
                page.get_by_label("Name").fill("Ada")
                self.assertEqual(page.title(), "BiDi")
                self.assertEqual(page.get_by_label("Name").input_value(), "Ada")
            finally:
                browser.close()


@unittest.skipUnless(CHROME, "Set BLOODWRIGHT_TEST_CHROME for live Chrome tests")
class ChromeTests(BrowserProcessChecks, unittest.TestCase):
    def test_direct_navigation_evaluation_screenshot_accessibility_and_cleanup(self):
        with launch_direct(**CHROME_OPTIONS) as client:
            pid = client.pid
            profile = profile_argument(pid)
            target = client.send("Target.createTarget", {"url": "about:blank"})
            session = client.send("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["sessionId"]
            client.send("Page.enable", session_id=session)
            navigation = client.send("Page.navigate", {"url": "data:text/html,<h1>Bloodwright</h1>"}, session)
            self.assertNotIn("errorText", navigation)
            try_until = time.monotonic() + 5
            expression = {"expression": "document.querySelector('h1')?.textContent", "returnByValue": True}
            while True:
                try:
                    value = client.send("Runtime.evaluate", expression, session)["result"].get("value")
                except CDPError as error:
                    if error.code != -32000:
                        raise
                    value = None
                if value == "Bloodwright" or time.monotonic() >= try_until:
                    break
                time.sleep(0.05)
            self.assertEqual(value, "Bloodwright")
            screenshot = client.send("Page.captureScreenshot", {"format": "png"}, session)
            self.assertTrue(base64.b64decode(screenshot["data"]).startswith(b"\x89PNG\r\n\x1a\n"))
            tree = client.send("Accessibility.getFullAXTree", session_id=session)
            self.assertTrue(any(node.get("name", {}).get("value") == "Bloodwright" for node in tree["nodes"]))
            with self.assertRaises(CDPError) as error:
                client.send("Unknown.command")
            self.assertEqual(error.exception.code, -32601)
        self.assert_exited(pid, profile)
        with self.assertRaisesRegex(ConnectionError, "closed"):
            client.send("Browser.getVersion")

    @unittest.skipUnless(sys.platform == "linux", "Requires Linux /proc")
    def test_browser_exits_when_its_parent_process_is_killed(self):
        script = (
            "import time\n"
            "from bloodwright.launcher import launch_browser\n"
            f"local = launch_browser(**{CHROME_OPTIONS!r})\n"
            "print(local.pid, flush=True)\n"
            "time.sleep(60)\n"
        )
        parent = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE)
        self.addCleanup(parent.stdout.close)
        self.addCleanup(parent.wait)
        self.addCleanup(parent.kill)
        pid = int(parent.stdout.readline())
        profile = Path(profile_argument(pid).partition(b"=")[2].decode())
        self.addCleanup(shutil.rmtree, profile, ignore_errors=True)
        parent.kill()

        def running():
            try:
                return ") Z " not in Path(f"/proc/{pid}/stat").read_text()
            except FileNotFoundError:
                return False

        deadline = time.monotonic() + 10
        while running() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(running())

    def test_remote_attach_keeps_browser_running(self):
        local = launch_browser(**CHROME_OPTIONS)
        self.addCleanup(local.close)
        address = "http://" + urlsplit(local.endpoint).netloc
        with connect_direct(address) as client:
            self.assertIsNone(client.pid)
            self.assertIn("Chrome", client.send("Browser.getVersion")["product"])
        self.assertIsNone(local.process.poll())
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(cdp_url=address)
            self.assertEqual(len(browser.contexts), 1)
            page = browser.new_page()
            page.goto("data:text/html,<h1>Remote</h1>")
            self.assertEqual(page.get_by_role("heading").inner_text(), "Remote")
            browser.close()
        self.assertIsNone(local.process.poll())

    def test_sync_launch_lists_only_created_contexts(self):
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(**CHROME_OPTIONS)
            self.assertEqual(browser.contexts, [])
            context = browser.new_context()
            self.assertEqual(browser.contexts, [context])
            context.close()
            self.assertEqual(browser.contexts, [])
            browser.close()
            browser = playwright.chromium.launch(**CHROME_OPTIONS, args=["about:blank"])
            self.assertEqual(len(browser.contexts), 1)
            browser.close()

    def test_async_launch_lists_only_created_contexts(self):
        async def exercise():
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(**CHROME_OPTIONS)
                self.assertEqual(browser.contexts, [])
                context = await browser.new_context()
                self.assertEqual(browser.contexts, [context])
                await browser.close()

        asyncio.run(exercise())

    def test_autoplay_plays_html5_audio_and_video(self):
        # The page starts playback itself: Playwright's `evaluate` would count as a user gesture.
        html = f"""<video src="data:video/webm;base64,{base64.b64encode(CLIP.read_bytes()).decode()}"></video><script>
            const video = document.querySelector('video');
            video.onended = () => document.title = [
              video.currentTime > 0.9, video.webkitAudioDecodedByteCount > 0,
              video.getVideoPlaybackQuality().totalVideoFrames > 0].join();
            video.play().catch(error => document.title = error.name);
        </script>"""
        url = "data:text/html;base64," + base64.b64encode(html.encode()).decode()

        def title(browser):
            page = browser.new_page()
            page.goto(url)
            page.wait_for_function("document.title")
            return page.title()

        async def async_title():
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(**CHROME_OPTIONS, autoplay=True, mute_audio=True)
                page = await browser.new_page()
                await page.goto(url)
                await page.wait_for_function("document.title")
                return await page.title()

        with sync_playwright() as playwright:
            for options, expected in (({}, "NotAllowedError"), ({"autoplay": True}, "true,true,true")):
                with self.subTest(options=options):
                    browser = playwright.chromium.launch(**CHROME_OPTIONS, **options)
                    self.assertEqual(title(browser), expected)
                    browser.close()
        self.assertEqual(asyncio.run(async_title()), "true,true,true")

    @unittest.skipUnless(sys.platform == "linux", "Requires Linux /proc")
    def test_direct_launch_applies_media_flags(self):
        with launch_direct(**CHROME_OPTIONS, autoplay=True, mute_audio=True) as cdp:
            arguments = Path(f"/proc/{cdp.pid}/cmdline").read_bytes().decode().split("\x00")
            self.assertIn("--autoplay-policy=no-user-gesture-required", arguments)
            self.assertIn("--mute-audio", arguments)

    def test_sync_close_stops_owned_browser(self):
        from bloodwright.sync_api import Error
        from playwright.sync_api import Error as UpstreamError

        self.assertIs(Error, UpstreamError)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(**CHROME_OPTIONS)
            page = browser.new_page()
            page.goto("data:text/html,<button>Local</button>")
            self.assertEqual(page.get_by_role("button").inner_text(), "Local")
            session = browser.new_browser_cdp_session()
            pid = next(info["id"] for info in session.send("SystemInfo.getProcessInfo")["processInfo"]
                       if info["type"] == "browser")
            profile = profile_argument(pid)
            browser.close()
            self.assert_exited(pid, profile)

    def test_async_stop_closes_owned_browser(self):
        async def exercise():
            playwright = await async_playwright().start()
            try:
                browser = await playwright.chromium.launch(**CHROME_OPTIONS)
                page = await browser.new_page()
                await page.goto("data:text/html,<h1>Async</h1>")
                self.assertEqual(await page.get_by_role("heading").inner_text(), "Async")
                session = await browser.new_browser_cdp_session()
                info = await session.send("SystemInfo.getProcessInfo")
                pid = next(entry["id"] for entry in info["processInfo"] if entry["type"] == "browser")
                profile = profile_argument(pid)
            finally:
                await playwright.stop()
            self.assert_exited(pid, profile)

        asyncio.run(exercise())
