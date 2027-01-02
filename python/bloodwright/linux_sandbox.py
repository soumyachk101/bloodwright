"""Chrome's sandbox on Linux systems that block user namespaces. Mirrors packages/bloodwright/linux-sandbox.js."""
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
import warnings
from collections.abc import Mapping, Sequence
from contextlib import suppress
from functools import lru_cache
from pathlib import Path

_HELPERS = (
    "/opt/google/chrome/chrome-sandbox", "/opt/microsoft/msedge/msedge-sandbox",
    "/opt/brave.com/brave/chrome-sandbox", "/usr/lib/chromium/chrome-sandbox",
)
# CAP_SETGID, CAP_SETUID, CAP_SYS_CHROOT and CAP_SYS_ADMIN, which containers often take away even from setuid programs.
_HELPER_CAPABILITIES = 1 << 6 | 1 << 7 | 1 << 18 | 1 << 21


def _read(path: str) -> str:
    try:
        return Path(path).read_text().strip()
    except (OSError, UnicodeDecodeError):
        return ""


def _needs_approval() -> bool:
    """Whether this is Ubuntu, which lets only approved programs create the user namespaces that Chrome's sandbox prefers."""
    return _read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") == "1"


def _confined(label: str) -> bool:
    return label not in ("", "unconfined")


def _limited() -> bool:
    """Whether this process has limits that a browser inherits and that can block user namespaces, as most containers do."""
    return (re.search(r"^Seccomp:\s*0$", _read("/proc/self/status"), re.MULTILINE) is None
            or _confined(_read("/proc/self/attr/current"))
            or _read("/proc/sys/kernel/unprivileged_userns_clone") == "0"
            or _read("/proc/sys/user/max_user_namespaces") == "0")


@lru_cache(maxsize=None)
def _can_create_namespace() -> bool | None:
    """Tries to create a user namespace. `None` when that says nothing about the browser."""
    try:
        status = subprocess.run(["unshare", "-U", "true"], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
    except OSError:
        return None
    if status == 0:
        return True
    inconclusive = _needs_approval() and not _confined(_read("/proc/self/attr/current"))
    return False if status == 1 and not inconclusive else None


def _is_program(path: str) -> bool:
    """A script can start any browser, so its own name and profile say nothing."""
    try:
        with open(path, "rb") as file:
            return file.read(4) == b"\x7fELF"
    except OSError:
        return False


# Browsers that exited because they could not start their sandbox.
_failed: set[str] = set()


def _reports_no_sandbox(executable_path: str, env: Mapping[str, str]) -> bool:
    """Starts the browser alone to read why it exits. Its helpers can outlive it, so its output goes to a file."""
    with (tempfile.TemporaryDirectory(prefix="bloodwright-sandbox-", ignore_cleanup_errors=True) as profile,
          tempfile.TemporaryFile() as output):
        try:
            process = subprocess.Popen(
                [executable_path, "--headless", "--disable-gpu", f"--user-data-dir={profile}", "--dump-dom", "about:blank"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=output, env=env, start_new_session=True)
        except OSError:
            return False
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            pass
        finally:
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        output.seek(0)
        return re.search(rb"No usable sandbox|credentials\.cc.*Permission denied", output.read()) is not None


def _can_run_helper() -> bool:
    status = _read("/proc/self/status")
    bounding = re.search(r"^CapBnd:\s*([0-9a-f]+)$", status, re.MULTILINE)
    return (re.search(r"^NoNewPrivs:\s*0$", status, re.MULTILINE) is not None and bounding is not None
            and int(bounding[1], 16) & _HELPER_CAPABILITIES == _HELPER_CAPABILITIES)


def _is_helper(path: str) -> bool:
    """Whether this is a root-owned setuid program that nobody else can change, as Chrome requires."""
    try:
        info = os.stat(path)
    except OSError:
        return False
    return (info.st_uid == 0 and bool(info.st_mode & stat.S_ISUID) and bool(info.st_mode & stat.S_IXOTH)
            and not info.st_mode & (stat.S_IWGRP | stat.S_IWOTH))


def _find_helper(env: Mapping[str, str], args: Sequence[str]) -> str | None:
    configured = env.get("CHROME_DEVEL_SANDBOX")
    candidates = _HELPERS if configured is None else (configured,)
    return next(filter(_is_helper, candidates), None) if _can_run_helper() and "--disable-setuid-sandbox" not in args else None


@lru_cache(maxsize=None)
def _approved(executable_path: str) -> bool:
    """Whether AppArmor has a profile for this browser. The kernel picks the profile when a program starts."""
    try:
        process = subprocess.Popen([executable_path, "--version"], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    try:
        return _confined(_read(f"/proc/{process.pid}/attr/current"))
    finally:
        process.kill()
        process.wait()


def playwright_cache(env: Mapping[str, str]) -> Path | None:
    """The directory where Playwright keeps downloaded browsers."""
    configured = env.get("PLAYWRIGHT_BROWSERS_PATH")
    if configured == "0":
        try:
            import playwright
        except ImportError:
            return None
        return Path(playwright.__file__).parent / "driver" / "package" / ".local-browsers"
    if configured:
        return Path(configured).absolute()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "ms-playwright"
    if os.name == "nt":
        return Path(env.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "ms-playwright"
    return Path(env.get("XDG_CACHE_HOME") or Path(env.get("HOME") or Path.home()) / ".cache") / "ms-playwright"


def find_headless_shell(env: Mapping[str, str]) -> str | None:
    """The newest complete `chrome-headless-shell` in Playwright's browser cache."""
    cache = playwright_cache(env)
    if cache is None:
        return None
    installs = [path for path in cache.glob("chromium_headless_shell-*") if path.name.rpartition("-")[2].isdigit()]
    for install in sorted(installs, key=lambda path: int(path.name.rpartition("-")[2]), reverse=True):
        # Playwright writes the marker last, so an interrupted download has none.
        if (install / "INSTALLATION_COMPLETE").exists():
            for binary in install.glob("chrome-headless-shell-*/chrome-headless-shell*"):
                if binary.name in ("chrome-headless-shell", "chrome-headless-shell.exe") and os.access(binary, os.X_OK):
                    return str(binary)
    return None


_OPT_OUT = 'or pass args=["--no-sandbox"] if you trust every page you open.'
_ROOT_HELP = f"The browser's sandbox does not work as root. Run as another user, {_OPT_OUT}"
_LIMITED_HELP = ("This container or system blocks the browser's sandbox. Allow user namespaces, for example with a "
                 f"Docker seccomp profile, {_OPT_OUT}")
_APPROVAL_HELP = ("This system blocks the browser's sandbox. Install Google Chrome, whose sandbox helper Bloodwright can "
                  f"use, {_OPT_OUT}")


def _inspect(executable_path: str, args: Sequence[str], env: Mapping[str, str]) -> tuple[str | None, str | None]:
    """The helper that the sandbox needs, if any, and why the sandbox cannot start, if so. It never starts as root."""
    if not sys.platform.startswith("linux") or "--no-sandbox" in args:
        return None, None
    if os.geteuid() == 0:
        return None, _ROOT_HELP
    cache = playwright_cache(env)
    # Other browsers may have an AppArmor profile of their own.
    downloaded = ((os.path.basename(executable_path) == "chrome-headless-shell"
                   or cache is not None and cache in Path(executable_path).parents) and _is_program(executable_path))
    blocked = _limited() and _can_create_namespace() is False and (downloaded or not _can_run_helper())
    if blocked or executable_path in _failed:
        helper = _find_helper(env, args)
        return helper, None if helper else _LIMITED_HELP
    # An installed browser may have a helper of its own, or a profile that lets it create namespaces.
    # `sandbox_failed` finds out when the launch fails.
    if not downloaded or not _needs_approval():
        return None, None
    if helper := _find_helper(env, args):
        return helper, None
    return None, None if _approved(executable_path) else _APPROVAL_HELP


def sandbox_launch(
    executable_path: str, *, args: Sequence[str] | None = None, env: Mapping[str, str] | None = None,
    chromium_sandbox: bool | None = None, optional: bool = True,
) -> tuple[bool, list[str], dict[str, str]]:
    """Whether the browser keeps its sandbox, and the switches and environment it needs for that.

    `optional` is for the Playwright API: Playwright has no sandbox by default, so code written for it runs without
    one where it cannot start. Other launches fail there, and so do callers who ask for `chromium_sandbox=True`.
    """
    if chromium_sandbox is False:
        return False, [], {}
    helper, blocked = _inspect(executable_path, args or (), {**os.environ, **(env or {})})
    if helper:
        # Without the switch, Chrome tries a namespace first and exits when it is refused.
        return True, ["--disable-namespace-sandbox"], {"CHROME_DEVEL_SANDBOX": helper}
    if not blocked:
        return True, [], {}
    if not optional or chromium_sandbox:
        raise RuntimeError(blocked)
    _warn()
    return False, [], {}


def sandbox_failed(executable_path: str, args: Sequence[str] | None, env: Mapping[str, str] | None) -> bool:
    """Whether a launch failed because of the sandbox. If so, the next `sandbox_launch` of this browser knows."""
    search_env = {**os.environ, **(env or {})}
    if (not sys.platform.startswith("linux") or "--no-sandbox" in (args or ())
            or _inspect(executable_path, args or (), search_env) != (None, None)
            or not _reports_no_sandbox(executable_path, search_env)):
        return False
    _failed.add(executable_path)
    return True


@lru_cache(maxsize=None)
def _warn() -> None:
    warnings.warn("The browser's sandbox cannot start here, so the browser runs without it, as it does in Playwright. "
                  "Only open pages you trust.", RuntimeWarning, stacklevel=4)
