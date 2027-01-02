import os
import platform
import sys
from pathlib import Path
from typing import Mapping


NATIVE_PLATFORMS = ("linux-x64", "linux-arm64", "darwin-arm64")
_PACKAGE_DIR = Path(__file__).resolve().parent


def get_native_platform(system: str | None = None, machine: str | None = None) -> str:
    system = (sys.platform if system is None else system).lower()
    machine = (platform.machine() if machine is None else machine).lower()
    if system.startswith("linux"):
        system = "linux"
    elif system == "windows":
        system = "win32"
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(machine, machine)
    return f"{system}-{arch}"


def _supports_native_bundle() -> bool:
    if get_native_platform() not in NATIVE_PLATFORMS:
        return False
    if sys.platform.startswith("linux"):
        libc, version = platform.libc_ver()
        parts = version.split(".")[:2]
        return (
            libc == "glibc" and len(parts) == 2 and all(part.isdecimal() for part in parts)
            and tuple(map(int, parts)) >= (2, 34)
        )
    major = platform.release().split(".")[0]
    return major.isdecimal() and int(major) >= 24


def _existing_file(path: str | os.PathLike[str] | None) -> Path | None:
    if not path:
        return None
    try:
        candidate = Path(path).resolve()
        return candidate if candidate.is_file() else None
    except (OSError, RuntimeError, ValueError):
        return None


def find_native_binary(
    *,
    env: Mapping[str, str] | None = None,
    system: str | None = None,
    machine: str | None = None,
    package_dir: str | os.PathLike[str] | None = None,
    repo_driver_path: str | os.PathLike[str] | None = None,
    include_bundled: bool = True,
) -> Path | None:
    env = os.environ if env is None else env
    if override := _existing_file(env.get("BLOODWRIGHT_NATIVE_BIN")):
        return override
    target = get_native_platform(system, machine)
    binary_name = "bloodwright.exe" if target.startswith("win32-") else "bloodwright"
    package_dir = _PACKAGE_DIR if package_dir is None else Path(package_dir)
    if include_bundled:
        if bundled := _existing_file(package_dir / "_native" / target / binary_name):
            return bundled
    if target == get_native_platform():
        if repo_driver_path is None:
            repo_driver_path = package_dir / "../../driver/build" / binary_name
        return _existing_file(repo_driver_path)
    return None
