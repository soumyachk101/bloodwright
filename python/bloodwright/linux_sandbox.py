"""Chrome's sandbox on Linux systems that block user namespaces. Mirrors packages/bloodwright/linux-sandbox.js."""
import os
import re
import stat
import subprocess
import sys
import warnings
from collections.abc import Mapping, Sequence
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


def _restricted() -> bool:
    return sys.platform.startswith("linux") and (
        _read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") == "1"
        or _read("/proc/sys/kernel/unprivileged_userns_clone") == "0"
        or _read("/proc/sys/user/max_user_namespaces") == "0"
    )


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


def _find_helper(env: Mapping[str, str]) -> str | None:
    configured = env.get("CHROME_DEVEL_SANDBOX")
    candidates = _HELPERS if configured is None else (configured,)
    return next(filter(_is_helper, candidates), None) if _can_run_helper() else None


@lru_cache(maxsize=None)
def _approved(executable_path: str) -> bool:
    """Whether AppArmor has a profile for this browser. The kernel picks the profile when a program starts."""
    try:
        process = subprocess.Popen([executable_path, "--version"], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    try:
        return _read(f"/proc/{process.pid}/attr/current") not in ("", "unconfined")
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
    search_env = {**os.environ, **(env or {})}
    cache = playwright_cache(search_env)
    # Other browsers may be wrapper scripts or have an AppArmor profile of their own.
    downloaded = (os.path.basename(executable_path) == "chrome-headless-shell"
                  or cache is not None and cache in Path(executable_path).parents)
    opted_out = any(arg in ("--no-sandbox", "--disable-setuid-sandbox") for arg in args or ())
    if opted_out or not downloaded or not _restricted():
        return True, [], {}
    if helper := _find_helper(search_env):
        # Without the switch, Chrome tries a namespace first and exits when it is refused.
        return True, ["--disable-namespace-sandbox"], {"CHROME_DEVEL_SANDBOX": helper}
    if _approved(executable_path):
        return True, [], {}
    if not optional or chromium_sandbox:
        raise RuntimeError("This system blocks the browser's sandbox. Install Google Chrome, whose sandbox helper "
                           "Bloodwright can use, or pass args=[\"--no-sandbox\"] if you trust every page you open.")
    _warn()
    return False, [], {}


@lru_cache(maxsize=None)
def _warn() -> None:
    warnings.warn("This system blocks the browser's sandbox, so the browser runs without it, as it does in Playwright. "
                  "Only open pages you trust.", RuntimeWarning, stacklevel=4)
