import tempfile
import unittest
from pathlib import Path

from bloodwright import NATIVE_PLATFORMS, find_native_binary, get_native_platform


class NativeBinaryTests(unittest.TestCase):
    def test_normalizes_platform_names(self):
        for system, machine, target in (
            ("linux", "x86_64", "linux-x64"),
            ("Linux", "aarch64", "linux-arm64"),
            ("Darwin", "arm64", "darwin-arm64"),
            ("darwin", "x86_64", "darwin-x64"),
            ("win32", "AMD64", "win32-x64"),
            ("Windows", "AMD64", "win32-x64"),
        ):
            with self.subTest(system=system, machine=machine):
                self.assertEqual(get_native_platform(system, machine), target)
        self.assertEqual(NATIVE_PLATFORMS, ("linux-x64", "linux-arm64", "darwin-arm64"))

    def test_discovers_override_bundled_then_host_checkout_binary(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            package_dir = root / "python" / "bloodwright"
            target = get_native_platform()
            name = "bloodwright.exe" if target.startswith("win32-") else "bloodwright"
            bundled = package_dir / "_native" / target / name
            checkout = root / "driver" / "build" / name
            override = root / "override"
            for file in (bundled, checkout, override):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.touch()
            self.assertEqual(find_native_binary(package_dir=package_dir, env={
                "BLOODWRIGHT_NATIVE_BIN": str(override),
            }), override)
            self.assertEqual(find_native_binary(package_dir=package_dir, env={
                "BLOODWRIGHT_NATIVE_BIN": str(root),
            }), bundled)
            bundled.unlink()
            self.assertEqual(find_native_binary(package_dir=package_dir, env={
                "BLOODWRIGHT_NATIVE_BIN": "\0",
            }), checkout)
            self.assertIsNone(find_native_binary(
                package_dir=package_dir, env={}, system="other", repo_driver_path=checkout,
            ))
            checkout.unlink()
            self.assertIsNone(find_native_binary(package_dir=package_dir, env={}))

    def test_looks_for_exe_on_windows(self):
        with tempfile.TemporaryDirectory() as directory:
            bundled = Path(directory) / "_native" / "win32-x64" / "bloodwright.exe"
            bundled.parent.mkdir(parents=True)
            bundled.touch()
            self.assertEqual(find_native_binary(
                package_dir=directory, env={}, system="Windows", machine="AMD64",
            ), bundled.resolve())
