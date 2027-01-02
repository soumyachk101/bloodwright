"""Synchronous, Playwright-free browser automation for agent workloads."""

from __future__ import annotations

import errno
import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any, Literal

from .cdp import CDPClient, CDPError, launch_direct
from .launcher import _browser_environment, discover_browser
from .native import _supports_native_bundle, find_native_binary


_LINE_LIMIT = 1024 * 1024
_TIMEOUT = 30_000


class _NativeDriver:
    def __init__(self, binary: Path, env: dict[str, str]) -> None:
        self.process = subprocess.Popen(
            [binary, "driver", "--native"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
        )
        self._id = 0

    def call(self, method: str, **params: Any) -> Any:
        self._id += 1
        request = json.dumps({
            "jsonrpc": "2.0", "id": self._id, "method": method, "params": params,
        }, ensure_ascii=False, allow_nan=False).encode("utf-8")
        if len(request) > _LINE_LIMIT:
            raise ValueError("JSON-RPC line exceeds 1 MiB")
        stdin, stdout = self.process.stdin, self.process.stdout
        assert stdin is not None and stdout is not None
        try:
            stdin.write(request + b"\n")
            stdin.flush()
            line = stdout.readline()
        except OSError as error:
            raise ConnectionError("Native Blood driver disconnected") from error
        if not line:
            raise ConnectionError("Native Blood driver exited without a reply")
        try:
            reply = json.loads(line)
        except (ValueError, RecursionError):
            raise ConnectionError("Invalid native Blood driver reply") from None
        if not isinstance(reply, dict) or reply.get("jsonrpc") != "2.0" or reply.get("id") != self._id:
            raise ConnectionError("Invalid native Blood driver reply")
        if isinstance(reply.get("error"), dict):
            raise CDPError(method, reply["error"])
        if "result" not in reply:
            raise ConnectionError("Invalid native Blood driver reply")
        return reply["result"]

    def close(self) -> None:
        try:
            if self.process.stdin:
                try:
                    self.process.stdin.close()
                except BrokenPipeError:
                    pass
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        finally:
            if self.process.stdout:
                self.process.stdout.close()


class NativeBrowser:
    def __init__(self, driver: _NativeDriver | _DirectDriver, backend: Literal["native", "direct"]) -> None:
        self._driver = driver
        self.backend = backend
        self._closed = False

    def new_context(self) -> NativeContext:
        if self._closed:
            raise ConnectionError("Browser is closed")
        return NativeContext(self, self._driver.call("newContext")["contextId"])

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._driver.close()

    def __enter__(self) -> NativeBrowser:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


class NativeContext:
    def __init__(self, browser: NativeBrowser, context_id: str) -> None:
        self._browser = browser
        self._id = context_id
        self._closed = False

    def new_page(self) -> NativePage:
        if self._closed or self._browser._closed:
            raise ConnectionError("Context is closed")
        result = self._browser._driver.call("newPage", contextId=self._id)
        return NativePage(self, result["pageId"])

    def close(self) -> None:
        if not self._closed and not self._browser._closed:
            self._browser._driver.call("closeContext", contextId=self._id)
            self._closed = True


class NativePage:
    def __init__(self, context: NativeContext, page_id: str) -> None:
        self._context = context
        self._id = page_id
        self._url = "about:blank"
        self._closed = False

    def _call(self, method: str, **params: Any) -> Any:
        if self._closed or self._context._closed or self._context._browser._closed:
            raise ConnectionError("Page is closed")
        result = self._context._browser._driver.call(method, pageId=self._id, **params)
        self._url = result["url"]
        return result["value"]

    @property
    def url(self) -> str:
        return self._url

    def goto(self, url: str, timeout: int = _TIMEOUT) -> dict | None:
        """Navigate and wait for load. Timeout is in milliseconds; zero disables it."""
        return self._call("goto", url=url, timeout=_timeout(timeout))

    def click(self, selector: str, timeout: int = _TIMEOUT, force: bool = False) -> None:
        self._call("click", selector=selector, timeout=_timeout(timeout), force=force)

    def fill(self, selector: str, value: str, timeout: int = _TIMEOUT) -> None:
        self._call("fill", selector=selector, value=value, timeout=_timeout(timeout))

    def text_content(self, selector: str, timeout: int = _TIMEOUT) -> str | None:
        return self._call("textContent", selector=selector, timeout=_timeout(timeout))

    def evaluate(self, expression: str) -> Any:
        return self._call("evaluate", expression=expression).get("value")

    def title(self) -> str:
        return self._call("title")

    def aria_snapshot(self, selector: str, timeout: int = _TIMEOUT) -> str:
        return self._call("ariaSnapshot", selector=selector, timeout=_timeout(timeout))

    def close(self) -> None:
        if not self._closed and not self._context._closed and not self._context._browser._closed:
            self._context._browser._driver.call("closePage", pageId=self._id)
            self._closed = True


def _timeout(timeout: int) -> int:
    if not isinstance(timeout, int) or isinstance(timeout, bool) or timeout < 0:
        raise ValueError("Timeout must be a non-negative integer in milliseconds")
    return timeout


def _deadline(timeout: int) -> float:
    return time.monotonic() + timeout / 1000 if timeout else float("inf")


def _pause(deadline: float, timeout: int) -> None:
    delay = deadline - time.monotonic()
    if delay <= 0:
        raise TimeoutError(f"Timeout {timeout}ms exceeded")
    time.sleep(min(delay, 0.05))


class _DirectPage:
    def __init__(self, client: CDPClient, session: str) -> None:
        self.client = client
        self.session = session

    def send(self, method: str, **params: Any) -> dict:
        return self.client.send(method, params, self.session)

    def evaluate(self, expression: str) -> Any:
        result = self.send("Runtime.evaluate", expression=expression, returnByValue=True, awaitPromise=True)
        if error := result.get("exceptionDetails"):
            raise RuntimeError(error.get("exception", {}).get("description") or error["text"])
        return result["result"].get("value")

    def navigate(self, url: str, timeout: int) -> dict | None:
        deadline = _deadline(timeout)
        self.client.events.clear()
        result = self.send("Page.navigate", url=url)
        if error := result.get("errorText"):
            raise RuntimeError(error)
        if result.get("isDownload"):
            raise RuntimeError("Navigation started a download")
        loader = result.get("loaderId")
        if not loader:
            return None
        response = None
        while True:
            while self.client.events:
                event = self.client.events.popleft()
                if event.get("sessionId") != self.session:
                    continue
                params = event.get("params", {})
                if params.get("loaderId") != loader or params.get("frameId") != result["frameId"]:
                    continue
                if event["method"] == "Network.responseReceived" and params.get("type") == "Document":
                    response = params["response"]
                if event["method"] == "Page.lifecycleEvent" and params.get("name") == "load":
                    return response
            _pause(deadline, timeout)
            self.send("Page.getFrameTree")

    def _selector(self, selector: str, body: str, timeout: int) -> Any:
        deadline = _deadline(timeout)
        expression = f"""(() => {{
          const el = document.querySelector({json.dumps(selector)});
          if (!el) return null;
          {body}
        }})()"""
        while True:
            if (result := self.evaluate(expression)) is not None:
                return result["value"]
            _pause(deadline, timeout)

    def click(self, selector: str, timeout: int, force: bool) -> None:
        check_hit = "" if force else """
          const hit = document.elementFromPoint(x, y);
          if (!hit || !el.contains(hit)) throw new Error('Cannot click target: obscured');
        """
        point = self._selector(selector, """
          if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return null;
          el.scrollIntoView({block: 'center', inline: 'center'});
          const r = el.getBoundingClientRect();
          const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
          const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
        """ + ("" if force else "if (el.matches(':disabled') || el.closest('[aria-disabled=true]')) return null;")
            + check_hit + "return {value: {x, y}};", timeout)
        self.send("Input.dispatchMouseEvent", type="mouseMoved", **point)
        for event in ("mousePressed", "mouseReleased"):
            self.send("Input.dispatchMouseEvent", type=event, button="left", clickCount=1, **point)

    def fill(self, selector: str, value: str, timeout: int) -> None:
        direct = self._selector(selector, """
          if (el.matches(':disabled') || el.closest('[aria-disabled=true]') ||
              !el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return null;
          if (el.readOnly || !(el.isContentEditable || el.matches('textarea, input'))) {
            throw new Error('Target is not an editable text field');
          }
          el.focus();
          if (el.matches('input:is([type=color], [type=date], [type=datetime-local], [type=month], [type=range], [type=time], [type=week])')) {
            const value = """ + json.dumps(value) + """;
            const clone = el.cloneNode();
            clone.value = value;
            if (clone.value !== value) throw new Error('Invalid value for ' + el.type + ' input');
            el.value = value;
            el.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return {value: true};
          }
          if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          } else {
            if (!el.matches('textarea, input:not([type]), input:is([type=text], [type=search], [type=url], [type=tel], [type=email], [type=password], [type=number])')) {
              throw new Error('Target is not an editable text field');
            }
            el.select();
          }
          return {value: false};
        """, timeout)
        if not direct:
            if value:
                self.send("Input.insertText", text=value)
            else:
                for event in ("rawKeyDown", "keyUp"):
                    self.send("Input.dispatchKeyEvent", type=event, key="Backspace", code="Backspace",
                              windowsVirtualKeyCode=8)

    def aria_snapshot(self, selector: str, timeout: int) -> str:
        self._selector(selector, "return {value: true};", timeout)
        node = self.send("Runtime.evaluate", expression=f"document.querySelector({json.dumps(selector)})")
        object_id = node["result"].get("objectId")
        if not object_id:
            raise RuntimeError("No accessibility root")
        try:
            backend = self.send("DOM.describeNode", objectId=object_id)["node"]["backendNodeId"]
        finally:
            self.send("Runtime.releaseObject", objectId=object_id)
        nodes = self.send("Accessibility.getFullAXTree")["nodes"]
        root = next((node for node in nodes if node.get("backendDOMNodeId") == backend), None)
        return _format_snapshot(root, nodes)


def _format_snapshot(root: dict | None, nodes: list[dict]) -> str:
    children = {node["nodeId"]: node for node in nodes}
    lines: list[str] = []
    pending = [(root, 0)] if root else []
    while pending:
        node, indent = pending.pop()
        role = node.get("role", {}).get("value")
        name = node.get("name", {}).get("value")
        if not node.get("ignored") and role not in (None, "none", "generic", "InlineTextBox"):
            label = f" {json.dumps(name, ensure_ascii=False)}" if name else ""
            lines.append("  " * indent + "- " + role + label)
            if role == "StaticText":
                continue
            indent += 1
        pending.extend((children[key], indent) for key in reversed(node.get("childIds", [])) if key in children)
    return "\n".join(lines)


class _DirectDriver:
    def __init__(self, client: CDPClient) -> None:
        self._client = client
        self._pages: dict[str, tuple[str, _DirectPage]] = {}

    def call(self, method: str, **params: Any) -> Any:
        if method == "newContext":
            result = self._client.send("Target.createBrowserContext", {"disposeOnDetach": True})
            return {"contextId": result["browserContextId"]}
        if method == "closeContext":
            context = params["contextId"]
            self._client.send("Target.disposeBrowserContext", {"browserContextId": context})
            self._pages = {target: page for target, page in self._pages.items() if page[0] != context}
            return None
        if method == "newPage":
            context = params["contextId"]
            result = self._client.send("Target.createTarget", {"url": "about:blank", "browserContextId": context})
            target = result["targetId"]
            try:
                session = self._client.send("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
                page = _DirectPage(self._client, session)
                page.send("Page.enable")
                page.send("Page.setLifecycleEventsEnabled", enabled=True)
                page.send("Network.enable")
                page.send("Emulation.setDeviceMetricsOverride",
                          width=1280, height=720, deviceScaleFactor=1, mobile=False)
            except BaseException:
                try:
                    self._client.send("Target.closeTarget", {"targetId": target})
                except (OSError, CDPError):
                    pass
                raise
            self._pages[target] = context, page
            return {"pageId": target}
        target = params["pageId"]
        if method == "closePage":
            self._client.send("Target.closeTarget", {"targetId": target})
            del self._pages[target]
            return None
        _, page = self._pages[target]
        timeout, selector = params.get("timeout", _TIMEOUT), params.get("selector")
        value = None
        if method == "goto":
            value = page.navigate(params["url"], timeout)
        elif method == "click":
            page.click(selector, timeout, params["force"])
        elif method == "fill":
            page.fill(selector, params["value"], timeout)
        elif method == "textContent":
            value = page._selector(selector, "return {value: el.textContent};", timeout)
        elif method == "title":
            value = page.evaluate("document.title")
        elif method == "evaluate":
            value = {"value": page.evaluate(params["expression"])}
        elif method == "ariaSnapshot":
            value = page.aria_snapshot(selector, timeout)
        else:
            raise ValueError(f"Unsupported page method: {method}")
        return {"value": value, "url": page.evaluate("location.href")}

    def close(self) -> None:
        self._pages.clear()
        self._client.close()


def launch_native(
    executable_path: str | os.PathLike[str] | None = None,
    chromium_sandbox: bool | None = None,
    headless: bool = True,
    native: bool = True,
) -> NativeBrowser:
    """Launch Chromium with the Blood driver, or use Python direct CDP when unavailable."""
    binary = None
    if headless and native and os.environ.get("BLOODWRIGHT_NATIVE") != "0":
        binary = find_native_binary(include_bundled=_supports_native_bundle())
    if binary is not None:
        executable, _ = discover_browser(engine="chromium", executable_path=executable_path)
        env = _browser_environment({"BLOODWRIGHT_BROWSER_PATH": executable})
        try:
            driver = _NativeDriver(binary, env)
        except OSError as error:
            if error.errno not in (errno.ENOENT, errno.ENOEXEC, errno.EACCES) and getattr(error, "winerror", None) != 193:
                raise
        else:
            try:
                driver.call("launch", chromiumSandbox=chromium_sandbox is True)
            except BaseException:
                driver.close()
                raise
            return NativeBrowser(driver, "native")
    args = None if chromium_sandbox else ["--no-sandbox"]
    client = launch_direct(engine="chromium", executable_path=executable_path, headless=headless, args=args)
    return NativeBrowser(_DirectDriver(client), "direct")
