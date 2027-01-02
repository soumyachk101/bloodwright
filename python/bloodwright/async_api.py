import asyncio
import os
from collections.abc import Mapping, Sequence
from threading import Event
from typing import TYPE_CHECKING

from ._compat import hide_default_context, playwright_api
from .launcher import BrowserProcess, Engine, discover_browser, launch_browser, opens_page, pipe_launch_options
from .linux_sandbox import sandbox_failed

if TYPE_CHECKING:
    from playwright.async_api import Browser, Playwright


def __getattr__(name: str):
    if name.startswith("_") and name != "__all__":
        raise AttributeError(name)
    return getattr(playwright_api("async_api"), name)


async def _start_browser(**options) -> BrowserProcess:
    cancel = Event()
    task = asyncio.create_task(asyncio.to_thread(launch_browser, _cancel=cancel, **options))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        cancel.set()
        try:
            local = await task
        except Exception:
            pass
        else:
            await asyncio.to_thread(local.close)
        raise


class _PlaywrightContext:
    def __init__(self) -> None:
        self._manager = playwright_api("async_api").async_playwright()
        self._browsers: set[BrowserProcess] = set()

    async def __aenter__(self) -> "Playwright":
        playwright = await self._manager.__aenter__()
        connect = playwright.chromium.connect_over_cdp
        native = playwright.chromium.launch

        async def release(local: BrowserProcess) -> None:
            try:
                await asyncio.to_thread(local.close)
            finally:
                self._browsers.discard(local)

        def disconnected(_, local: BrowserProcess) -> None:
            asyncio.create_task(release(local))

        async def launch(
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
                return await connect(cdp_url, timeout=timeout, slow_mo=slow_mo, headers=headers)
            executable_path, engine = discover_browser(engine=engine, executable_path=executable_path, env=env,
                                                       headless=headless)
            # A page opened by `args` lives in the default context, which only CDP attachment exposes.
            use_pipe = engine == "chromium" and not opens_page(args)

            async def start():
                if use_pipe:
                    return await native(**pipe_launch_options(
                        executable_path, headless=headless, args=args, low_memory=low_memory, autoplay=autoplay,
                        mute_audio=mute_audio, env=env, timeout=timeout, slow_mo=slow_mo))
                return await _start_browser(
                    engine=engine, executable_path=executable_path, headless=headless, args=args, low_memory=low_memory,
                    autoplay=autoplay, mute_audio=mute_audio, env=env, timeout=timeout, _replaces_playwright=True)

            try:
                local = await start()
            except Exception:
                if engine != "chromium" or not await asyncio.to_thread(sandbox_failed, executable_path, args, env):
                    raise
                local = await start()
            if use_pipe:
                return local
            self._browsers.add(local)
            try:
                browser = await connect(local.endpoint, timeout=timeout, slow_mo=slow_mo, headers=headers)
                # A page opened by `args` lives in the default context, so it has to stay reachable.
                if not opens_page(args):
                    hide_default_context(browser)
                browser.once("disconnected", lambda browser: disconnected(browser, local))
                close = browser.close

                async def close_local(*args, **kwargs) -> None:
                    try:
                        await close(*args, **kwargs)
                    finally:
                        await release(local)

                browser.close = close_local
                return browser
            except BaseException:
                await release(local)
                raise

        playwright.chromium.launch = launch
        playwright.stop = self.__aexit__
        return playwright

    async def start(self) -> "Playwright":
        return await self.__aenter__()

    async def __aexit__(self, *exc) -> None:
        try:
            await self._manager.__aexit__(*exc)
        finally:
            await asyncio.gather(*(asyncio.to_thread(local.close) for local in self._browsers))
            self._browsers.clear()


def async_playwright() -> _PlaywrightContext:
    return _PlaywrightContext()
