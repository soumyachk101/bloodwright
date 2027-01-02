import os
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING

from ._compat import hide_default_context, playwright_api
from .launcher import BrowserProcess, Engine, discover_browser, launch_browser, opens_page, pipe_launch_options
from .linux_sandbox import sandbox_failed

if TYPE_CHECKING:
    from playwright.sync_api import Browser, Playwright


def __getattr__(name: str):
    if name.startswith("_") and name != "__all__":
        raise AttributeError(name)
    return getattr(playwright_api("sync_api"), name)


class _PlaywrightContext:
    def __init__(self) -> None:
        self._manager = playwright_api("sync_api").sync_playwright()
        self._browsers: set[BrowserProcess] = set()

    def __enter__(self) -> "Playwright":
        playwright = self._manager.__enter__()
        connect = playwright.chromium.connect_over_cdp
        native = playwright.chromium.launch

        def release(local: BrowserProcess) -> None:
            try:
                local.close()
            finally:
                self._browsers.discard(local)

        def launch(
            *,
            engine: Engine = "auto",
            executable_path: str | os.PathLike | None = None,
            cdp_url: str | None = None,
            headless: bool = True,
            args: Sequence[str] | None = None,
            low_memory: bool = True,
            autoplay: bool = False,
            mute_audio: bool = False,
            env: Mapping[str, str] | None = None,
            timeout: float | None = None,
            slow_mo: float | None = None,
            headers: dict[str, str] | None = None,
        ) -> "Browser":
            if cdp_url is not None:
                return connect(cdp_url, timeout=timeout, slow_mo=slow_mo, headers=headers)
            executable_path, engine = discover_browser(engine=engine, executable_path=executable_path, env=env,
                                                       headless=headless)
            # A page opened by `args` lives in the default context, which only CDP attachment exposes.
            use_pipe = engine == "chromium" and not opens_page(args)

            def start():
                if use_pipe:
                    return native(**pipe_launch_options(
                        executable_path, headless=headless, args=args, low_memory=low_memory, autoplay=autoplay,
                        mute_audio=mute_audio, env=env, timeout=timeout, slow_mo=slow_mo))
                return launch_browser(
                    engine=engine, executable_path=executable_path, headless=headless, args=args, low_memory=low_memory,
                    autoplay=autoplay, mute_audio=mute_audio, env=env, timeout=timeout, _replaces_playwright=True)

            try:
                local = start()
            except Exception:
                if engine != "chromium" or not sandbox_failed(executable_path, args, env):
                    raise
                local = start()
            if use_pipe:
                return local
            self._browsers.add(local)
            try:
                browser = connect(local.endpoint, timeout=timeout, slow_mo=slow_mo, headers=headers)
                # A page opened by `args` lives in the default context, so it has to stay reachable.
                if not opens_page(args):
                    hide_default_context(browser)
                browser.once("disconnected", lambda _: release(local))
                close = browser.close

                def close_local(*args, **kwargs) -> None:
                    try:
                        close(*args, **kwargs)
                    finally:
                        release(local)

                browser.close = close_local
                return browser
            except BaseException:
                release(local)
                raise

        playwright.chromium.launch = launch
        playwright.stop = self.__exit__
        return playwright

    def start(self) -> "Playwright":
        return self.__enter__()

    def __exit__(self, *exc) -> None:
        try:
            self._manager.__exit__(*exc)
        finally:
            for local in tuple(self._browsers):
                try:
                    local.close()
                finally:
                    self._browsers.discard(local)


def sync_playwright() -> _PlaywrightContext:
    return _PlaywrightContext()
