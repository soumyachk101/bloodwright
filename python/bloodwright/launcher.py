import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Mapping, Sequence
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from threading import Event, Lock, RLock, Thread
from typing import BinaryIO, Literal
from urllib.parse import urlsplit

from .linux_sandbox import find_headless_shell, sandbox_launch


Engine = Literal["auto", "blood", "chromium"]
BrowserEngine = Literal["blood", "chromium"]
_SENSITIVE_ENV = re.compile(
    r"(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH|PRIVATE|COOKIE|SESSION_ID)(?:$|_)"
    r"|^(?:AWS_|OPENAI_|ANTHROPIC_|GEMINI_|GITHUB_|PYPI_|DATABASE_URL$)",
    re.IGNORECASE | re.ASCII,
)
_NAMES = {
    "blood": ("blood-browser",),
    "chromium": (
        "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
        "chrome", "microsoft-edge", "microsoft-edge-stable", "msedge", "brave-browser", "brave",
    ),
}
_LOW_MEMORY = (
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--disable-component-extensions-with-background-pages", "--disable-field-trial-config",
    # Also a Playwright default; cached previous pages otherwise stay resident.
    "--disable-back-forward-cache",
    # Chrome preloads an omnibox popup renderer that automation never shows.
    "--disable-features=WebUIOmniboxPopup,WebUIOmniboxAimPopup",
    # Saves a process. Linux only: elsewhere the separate network service is what gets sandboxed.
    *(("--enable-features=NetworkServiceInProcess2",) if sys.platform.startswith("linux") else ()),
)
# Playwright's own Chromium switches (playwright-core chromiumSwitches.ts), so tests that pass
# under stock Playwright see the same timers, focus, paint, and input behavior here.
_AUTOMATION = (
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding", "--disable-ipc-flooding-protection", "--disable-hang-monitor",
    "--disable-breakpad", "--disable-default-apps", "--disable-extensions", "--disable-popup-blocking",
    "--disable-prompt-on-repost", "--disable-search-engine-choice-screen", "--disable-infobars",
    "--allow-pre-commit-input", "--force-color-profile=srgb", "--metrics-recording-only",
    "--password-store=basic", "--use-mock-keychain", "--no-service-autorun",
    "--disable-features=" + ",".join((
        "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "HttpsUpgrades",
        "HttpsFirstBalancedModeAutoEnable", "LensOverlay", "MediaRouter", "PaintHolding",
        "SuppressFullscreenFromUnfocusedView", "ThirdPartyStoragePartitioning",
        "AvoidCorsURLLoaderRestartOnRedirect", "OptimizationHints", "NetworkTimeServiceQuerying",
        "AimEnabled", "PreconnectToSearch", "TcpPortRandomizationWin", "msForceBrowserSignIn",
        "msEdgeUpdateLaunchServicesPreferredVersion",
    )),
)
# Playwright's headless extras: no overlay scrollbars, and a mouse-like hover/pointer.
_HEADLESS = (
    "--hide-scrollbars",
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
)
_FEATURE_SWITCH = re.compile(r"--(?:enable|disable)-features=")
_MANAGED = {
    "--remote-debugging-port", "--remote-debugging-address", "--remote-debugging-pipe",
    "--user-data-dir", "--headless", "--host", "--port", "--remote-allow-origins",
}
_BROWSER_PATH = re.compile(r"/devtools/browser/[A-Za-z0-9_-]+")


def _find_binary(name: str, search_path: str) -> str | None:
    if os.path.dirname(name):
        return shutil.which(os.path.abspath(name))
    names = (name,)
    if os.name == "nt":
        extensions = tuple(filter(None, (os.environ.get("PATHEXT") or ".COM;.EXE;.BAT;.CMD").split(os.pathsep)))
        if not any(name.lower().endswith(ext.lower()) for ext in extensions):
            names = tuple(name + ext for ext in extensions)
    for directory in search_path.split(os.pathsep):
        if os.path.isabs(directory):
            for filename in names:
                binary = shutil.which(os.path.join(directory, filename))
                if binary is not None:
                    return binary
    return None


def discover_browser(
    *,
    engine: Engine = "auto",
    executable_path: str | os.PathLike | None = None,
    env: Mapping[str, str] | None = None,
    headless: bool = False,
) -> tuple[str, BrowserEngine]:
    if engine not in ("auto", "blood", "chromium"):
        raise ValueError("Unknown browser engine")
    search_env = {**os.environ, **(env or {})}
    search_path = search_env.get("PATH", search_env.get("Path", ""))
    override = executable_path if executable_path is not None else search_env.get("BLOODWRIGHT_BROWSER_PATH")
    if override is not None:
        binary = _find_binary(os.fspath(override), search_path)
        if binary is None:
            raise FileNotFoundError("Configured browser executable is not executable or was not found")
        if engine == "auto":
            engine = "blood" if Path(binary).name.lower() in ("blood-browser", "blood-browser.exe") else "chromium"
        return os.path.abspath(binary), engine
    engines = ("blood", "chromium") if engine == "auto" else (engine,)
    home = search_env.get("HOME", "")
    for kind in engines:
        for name in _NAMES[kind]:
            if binary := _find_binary(name, search_path):
                return os.path.abspath(binary), kind
        if (kind == "blood" and os.name == "posix" and os.path.isabs(home)
                and not (env is not None and ("PATH" in env or "Path" in env))):
            if binary := _find_binary(os.path.join(home, ".local", "bin", "blood-browser"), search_path):
                return binary, kind
    if headless and engine != "blood" and (shell := find_headless_shell(search_env)):
        return shell, "chromium"
    raise FileNotFoundError("No supported browser found; install one or set BLOODWRIGHT_BROWSER_PATH")


def _opens_page(arg: str) -> bool:
    if arg.startswith(("--app=", "-app=")):
        return True
    return bool(arg) and not arg.startswith("-") and not (os.name == "nt" and arg.startswith("/"))


def opens_page(args: Sequence[str] | None) -> bool:
    return any(_opens_page(arg.strip()) for arg in args or ())


def _features(flags: Sequence[str], kind: str) -> list[str]:
    prefix = f"--{kind}-features="
    return [name for flag in flags if flag.startswith(prefix) for name in flag[len(prefix):].split(",") if name]


def _feature_name(feature: str) -> str:
    """Drop the field trial and parameters from `Name<Trial:key/value`."""
    return re.split(r"[:<]", feature, maxsplit=1)[0]


def _merge_features(defaults: Sequence[str], args: Sequence[str]) -> list[str]:
    """Chromium reads only the last --enable-features and --disable-features, so pass each once."""
    # Keep the first position within each switch, but let the last mention choose the switch and token.
    merged = {
        kind: {_feature_name(token): token for token in _features(defaults, kind)}
        for kind in ("enable", "disable")
    }
    requested = {}
    for flag in args:
        if _FEATURE_SWITCH.match(flag):
            kind = "enable" if flag.startswith("--enable-") else "disable"
            for token in _features([flag], kind):
                name = _feature_name(token)
                requested[name] = kind
                merged[kind][name] = token
    for name, kind in requested.items():
        merged["disable" if kind == "enable" else "enable"].pop(name, None)
    return [
        *(flag for flag in defaults if not _FEATURE_SWITCH.match(flag)),
        *(f"--{kind}-features={','.join(names.values())}" for kind, names in merged.items() if names),
        *(flag for flag in args if not _FEATURE_SWITCH.match(flag)),
    ]


def launch_args(
    engine: BrowserEngine,
    profile: str,
    *,
    headless: bool = True,
    args: Sequence[str] | None = None,
    low_memory: bool = True,
    autoplay: bool = False,
    mute_audio: bool = False,
) -> list[str]:
    if engine == "blood" and not headless:
        raise ValueError("Blood Browser only supports headless launch")
    args = args or ()
    for arg in args:
        flag = arg.strip().partition("=")[0]
        if re.sub(r"^(?:--?|/)", "--", flag).lower() in _MANAGED:
            raise ValueError("Browser arguments must not override managed CDP, profile, or headless flags")
    flags = ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", f"--user-data-dir={profile}"]
    if engine == "chromium":
        defaults = ["--headless=new", *_HEADLESS] if headless else []
        defaults.extend((
            "--no-first-run", "--no-default-browser-check", *_AUTOMATION,
            "--disable-dev-shm-usage", "--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies",
        ))
        if not opens_page(args):
            defaults.append("--no-startup-window")
        if low_memory:
            defaults.extend(_LOW_MEMORY)
        if autoplay:
            flags.append("--autoplay-policy=no-user-gesture-required")
        if mute_audio:
            flags.append("--mute-audio")
        return [*flags, *_merge_features(defaults, args)]
    return [*flags, *args, "about:blank"]


def _browser_environment(overrides: Mapping[str, str] | None = None) -> dict[str, str]:
    env = {name: value for name, value in os.environ.items() if not _SENSITIVE_ENV.search(name)}
    if os.name == "nt":
        env.update((name.upper(), value) for name, value in (overrides or {}).items())
    else:
        env.update(overrides or {})
    return env


# Flags Playwright's own launch sets: the pipe transport, profile, headless mode, and startup window.
_PIPE_MANAGED = re.compile(r"--(?:remote-debugging-(?:address|port)|user-data-dir|headless|no-startup-window)(?:=|$)")


def pipe_launch_options(
    executable_path: str,
    *,
    headless: bool = True,
    args: Sequence[str] | None = None,
    low_memory: bool = True,
    autoplay: bool = False,
    mute_audio: bool = False,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    slow_mo: float | None = None,
) -> dict:
    """Playwright launch options with Bloodwright's flags.

    Playwright's own launch talks CDP over a pipe. Attaching over a WebSocket made Chromium page loads
    with hundreds of ES modules ~1.5x slower.
    """
    flags = launch_args("chromium", "", headless=headless, args=args, low_memory=low_memory,
                        autoplay=autoplay, mute_audio=mute_audio)
    sandbox, sandbox_args, sandbox_env = sandbox_launch(executable_path, args=args, env=env)
    return {
        "executable_path": executable_path,
        "headless": headless,
        "args": [*sandbox_args, *(flag for flag in flags if not _PIPE_MANAGED.match(flag))],
        # Playwright mutes headless audio and disables the back/forward cache, which Bloodwright leaves
        # to `mute_audio` and `low_memory`.
        "ignore_default_args": ([] if mute_audio else ["--mute-audio"])
        + ([] if low_memory else ["--disable-back-forward-cache"]),
        "chromium_sandbox": sandbox,
        "env": _browser_environment({**(env or {}), **sandbox_env}),
        "timeout": timeout,
        "slow_mo": slow_mo,
    }


def timeout_seconds(timeout: float | None) -> float | None:
    if timeout is None:
        return 30.0
    if not math.isfinite(timeout) or timeout < 0:
        raise ValueError("Timeout must be a non-negative finite number")
    return timeout / 1000 if timeout else None


_PIPE_LOCK = RLock()
_PIPES: set["_Pipe"] = set()


class _Pipe:
    """The parent's ends of a DevTools pipe."""

    def __init__(self, *fds: int) -> None:
        self.fds = fds
        if fds:
            _PIPES.add(self)

    def close(self) -> None:
        with _PIPE_LOCK:
            fds, self.fds = self.fds, ()
            _PIPES.discard(self)
            for fd in fds:
                os.close(fd)


# Chromium only sees its parent die once no process holds these, so forked children must drop them.
def _close_pipes_in_child() -> None:
    for pipe in tuple(_PIPES):
        pipe.close()
    _PIPE_LOCK.release()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(
        before=_PIPE_LOCK.acquire, after_in_parent=_PIPE_LOCK.release, after_in_child=_close_pipes_in_child,
    )


def _spawn(command: list[str], pipe: bool, **options) -> tuple[subprocess.Popen, _Pipe]:
    """Start the browser, returning the parent's ends of its DevTools pipe."""
    bash = shutil.which("bash") if pipe and os.name == "posix" else None
    if bash is None:
        return subprocess.Popen(command, **options), _Pipe()
    import fcntl

    with _PIPE_LOCK:
        child_read, parent_write = os.pipe()
        parent_read, child_write = os.pipe()
        ends = _Pipe(parent_read, parent_write)
    child_fds: list[int] = []
    try:
        # Numbers above 9 cannot collide with the 3 and 4 that Chromium expects.
        for fd in (child_read, child_write):
            child_fds.append(fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10))
        read, write = child_fds
        redirect = f'exec "$0" "$@" 3<&{read} 4>&{write} {read}<&- {write}>&-'
        process = subprocess.Popen(
            [bash, "-c", redirect, command[0], "--remote-debugging-pipe", *command[1:]],
            pass_fds=child_fds, **options,
        )
    except BaseException:
        ends.close()
        raise
    finally:
        for fd in (child_read, child_write, *child_fds):
            os.close(fd)
    return process, ends


class BrowserProcess:
    def __init__(
        self, process: subprocess.Popen, profile: tempfile.TemporaryDirectory, *, process_group: int | None = None,
        pipe: _Pipe | None = None,
    ) -> None:
        self.process = process
        self.profile = profile
        self.endpoint: str
        self._process_group = process_group
        self._pipe = pipe or _Pipe()
        self._lock = Lock()
        self._closed = False

    @property
    def pid(self) -> int:
        return self.process.pid

    def _stop_process_group(self, group: int) -> None:
        try:
            os.killpg(group, signal.SIGTERM)
            deadline = time.monotonic() + 4
            while True:
                self.process.poll()
                os.killpg(group, 0)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    os.killpg(group, signal.SIGKILL)
                    break
                time.sleep(min(remaining, 0.05))
        except ProcessLookupError:
            pass
        self.process.wait(timeout=4)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            try:
                if self._process_group is not None:
                    self._stop_process_group(self._process_group)
                elif self.process.poll() is None:
                    self.process.terminate()
                    try:
                        self.process.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        self.process.kill()
                        self.process.wait(timeout=4)
            finally:
                self._pipe.close()
                self.profile.cleanup()
                self._closed = True


def _loopback_endpoint(endpoint: str, port: int | None = None) -> str | None:
    try:
        url = urlsplit(endpoint)
        if (url.scheme == "ws" and url.hostname in ("localhost", "127.0.0.1")
                and url.port and (port is None or url.port == port)
                and _BROWSER_PATH.fullmatch(url.path) and "@" not in url.netloc
                and not url.fragment and not url.query):
            return url._replace(netloc=f"127.0.0.1:{url.port}").geturl()
    except (TypeError, ValueError):
        pass
    return None


def _stderr_endpoint(line: bytes) -> str | None:
    prefix = b"DevTools listening on "
    if not line.startswith(prefix):
        return None
    try:
        return _loopback_endpoint(line[len(prefix):].strip().decode("ascii"))
    except UnicodeDecodeError:
        return None


class _DevToolsStderr:
    def __init__(self) -> None:
        self.endpoint: str | None = None
        self.ready = Event()

    def read(self, stream: BinaryIO) -> None:
        with stream:
            for line in iter(lambda: stream.readline(8192), b""):
                if self.endpoint is None:
                    self.endpoint = _stderr_endpoint(line)
                    if self.endpoint is not None:
                        self.ready.set()


def _local_endpoint(profile: str, timeout: float) -> str | None:
    connection = None
    try:
        port = int((Path(profile) / "DevToolsActivePort").read_text().splitlines()[0])
        if not 0 < port < 65536:
            return None
        connection = HTTPConnection("127.0.0.1", port, timeout=timeout)
        connection.request("GET", "/json/version")
        response = connection.getresponse()
        if response.status != 200:
            return None
        return _loopback_endpoint(json.loads(response.read(65_536))["webSocketDebuggerUrl"], port)
    except (OSError, ValueError, TypeError, KeyError, IndexError, HTTPException):
        return None
    finally:
        if connection is not None:
            connection.close()
    return None


def launch_browser(
    *,
    engine: Engine = "auto",
    executable_path: str | os.PathLike | None = None,
    headless: bool = True,
    args: Sequence[str] | None = None,
    low_memory: bool = True,
    autoplay: bool = False,
    mute_audio: bool = False,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    _cancel: Event | None = None,
    _replaces_playwright: bool = False,
) -> BrowserProcess:
    wait = timeout_seconds(timeout)
    executable, kind = discover_browser(engine=engine, executable_path=executable_path, env=env, headless=headless)
    profile = tempfile.TemporaryDirectory(prefix="bloodwright-")
    start_new_session = os.name == "posix"
    try:
        flags = launch_args(kind, profile.name, headless=headless, args=args, low_memory=low_memory,
                            autoplay=autoplay, mute_audio=mute_audio)
        if kind == "chromium":
            sandbox, sandbox_args, sandbox_env = sandbox_launch(executable, args=args, env=env, optional=_replaces_playwright)
            flags = [*([] if sandbox else ["--no-sandbox"]), *sandbox_args, *flags]
            env = {**(env or {}), **sandbox_env}
        process, pipe = _spawn(
            [executable, *flags], kind == "chromium", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, env=_browser_environment(env), start_new_session=start_new_session,
        )
    except BaseException:
        profile.cleanup()
        raise
    local = BrowserProcess(process, profile, process_group=process.pid if start_new_session else None,
                           pipe=pipe)
    deadline = time.monotonic() + wait if wait is not None else math.inf
    try:
        stderr = _DevToolsStderr()
        Thread(target=stderr.read, args=(process.stderr,), daemon=True).start()
        while (remaining := deadline - time.monotonic()) > 0:
            if _cancel is not None and _cancel.is_set():
                raise RuntimeError("Browser launch cancelled")
            if process.poll() is not None:
                raise RuntimeError(f"Browser exited ({process.returncode}) before its DevTools endpoint was ready")
            if endpoint := _local_endpoint(profile.name, min(remaining, 0.2)) or stderr.endpoint:
                local.endpoint = endpoint
                return local
            stderr.ready.wait(min(remaining, 0.05))
        raise TimeoutError("Timed out waiting for the browser DevTools endpoint")
    except BaseException:
        local.close()
        raise
