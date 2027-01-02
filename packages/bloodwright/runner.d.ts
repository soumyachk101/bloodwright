import type { ChildProcess } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import type { LaunchOptions } from './direct.js';

interface Timed { timeout?: number }
type WaitUntil = 'commit' | 'load' | 'domcontentloaded' | 'networkidle';
interface NavigationOptions extends Timed { waitUntil?: WaitUntil }
interface TextOptions { exact?: boolean }
type Text = string | RegExp;
type SelectOption = string | { value?: string; label?: string; index?: number };
type SelectOptions = SelectOption | ElementHandle | readonly SelectOption[] | readonly ElementHandle[] | null;
interface FilePayload { name: string; mimeType: string; buffer: Buffer }

interface Point { x: number; y: number }
interface DragOptions extends ActionOptions {
  sourcePosition?: Point; targetPosition?: Point; steps?: number; trial?: boolean; force?: boolean; scroll?: 'auto' | 'none';
}

interface LocatorFilter { has?: Locator; hasNot?: Locator; hasText?: Text; hasNotText?: Text; visible?: boolean }
interface RoleOptions extends TextOptions {
  checked?: boolean; description?: Text; disabled?: boolean; expanded?: boolean; includeHidden?: boolean;
  level?: number; name?: Text; pressed?: boolean; selected?: boolean;
}

interface Finders {
  locator(selector: string | Locator, options?: LocatorFilter): Locator;
  frameLocator(selector: string): FrameLocator;
  getByRole(role: string, options?: RoleOptions): Locator;
  getByLabel(text: Text, options?: TextOptions): Locator;
  getByText(text: Text, options?: TextOptions): Locator;
  getByPlaceholder(text: Text, options?: TextOptions): Locator;
  getByTestId(id: Text): Locator;
  getByAltText(text: Text, options?: TextOptions): Locator;
  getByTitle(text: Text, options?: TextOptions): Locator;
}

type MouseButton = 'left' | 'right' | 'middle';
interface MouseOptions { button?: MouseButton; clickCount?: number }
interface ActionOptions extends Timed { signal?: AbortSignal }
export interface AriaSnapshotOptions extends ActionOptions {
  mode?: 'ai' | 'default';
  depth?: number;
  boxes?: boolean;
}
export interface AriaSnapshotNode {
  role: string;
  name?: string;
  text?: string;
  children?: (AriaSnapshotNode | string)[];
  checked?: true | 'mixed';
  disabled?: true;
  expanded?: true;
  active?: true;
  invalid?: true | 'grammar' | 'spelling';
  level?: number;
  pressed?: true | 'mixed';
  required?: true;
  selected?: true;
  ariaHidden?: true;
  url?: string;
  placeholder?: string;
  baseURI?: string;
  ref?: string;
  cursor?: 'pointer';
  box?: { x: number; y: number; width: number; height: number };
}
interface LocatorPointerOptions extends ActionOptions {
  modifiers?: readonly ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[];
  position?: { x: number; y: number };
  trial?: boolean;
  /** Skips the checks that wait for the element to be ready. */
  force?: boolean;
  scroll?: 'auto' | 'none';
}
interface ElementScreenshotOptions extends ActionOptions {
  type?: 'png' | 'jpeg' | 'webp';
  path?: string;
  quality?: number;
  style?: string;
  caret?: 'hide' | 'initial';
  animations?: 'disabled' | 'allow';
  mask?: readonly Locator[];
  maskColor?: string;
  omitBackground?: boolean;
  scale?: 'css' | 'device';
}
interface Mouse {
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(options?: MouseOptions): Promise<void>;
  up(options?: MouseOptions): Promise<void>;
  click(x: number, y: number, options?: MouseOptions & { delay?: number }): Promise<void>;
  dblclick(x: number, y: number, options?: { button?: MouseButton; delay?: number }): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}
type ColorScheme = 'light' | 'dark' | 'no-preference' | null;
type ReducedMotion = 'reduce' | 'no-preference' | null;

export type RouteURL = string | RegExp | ((url: URL) => boolean);
export interface RouteOverrides {
  url?: string;
  method?: string;
  headers?: Record<string, string | undefined>;
  postData?: APIRequestOptions['data'] | Uint8Array;
}
export interface RouteFetchOptions extends Timed {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  postData?: APIRequestOptions['data'] | Uint8Array;
  maxRedirects?: number;
  maxRetries?: number;
}
export interface RouteFulfillOptions {
  response?: APIResponse;
  status?: number; headers?: Record<string, string>; contentType?: string;
  body?: string | Uint8Array; json?: unknown; path?: string;
}
export interface Route {
  request(): Request;
  fetch(options?: RouteFetchOptions): Promise<APIResponse>;
  continue(overrides?: RouteOverrides): Promise<void>;
  fallback(overrides?: RouteOverrides): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fulfill(options?: RouteFulfillOptions): Promise<void>;
}
export type RouteHandler = (route: Route, request: Request) => unknown;
interface Routing {
  route(url: RouteURL, handler: RouteHandler, options?: { times?: number }): Promise<void>;
  unroute(url: RouteURL, handler?: RouteHandler): Promise<void>;
  unrouteAll(): Promise<void>;
  /** Answers requests from a HAR file, or records the file when `update` is set. */
  routeFromHAR(har: string, options?: {
    notFound?: 'abort' | 'fallback'; url?: string | RegExp;
    update?: boolean; updateContent?: 'embed' | 'attach'; updateMode?: 'minimal' | 'full';
  }): Promise<void>;
  routeWebSocket(url: RouteURL, handler: (webSocket: WebSocketRoute) => unknown): Promise<void>;
}
/** A WebSocket that a test answers, or its server side from `connectToServer()`. */
export interface WebSocketRoute extends AsyncDisposable {
  url(): string;
  protocols(): string[];
  send(message: string | Buffer): void;
  onMessage(handler: (message: string | Buffer) => unknown): void;
  onClose(handler: (code: number | undefined, reason: string | undefined) => unknown): void;
  close(options?: { code?: number; reason?: string }): Promise<void>;
  connectToServer(): WebSocketRoute;
}
export interface RequestTracing {
  start(options?: { name?: string; title?: string; screenshots?: boolean; snapshots?: boolean; sources?: boolean; live?: boolean }): Promise<AsyncDisposable>;
  startChunk(options?: { name?: string; title?: string }): Promise<AsyncDisposable>;
  stopChunk(options?: { path?: string }): Promise<void>;
  stop(options?: { path?: string }): Promise<void>;
  group(name: string, options?: { location?: { file: string; line?: number; column?: number } }): Promise<AsyncDisposable>;
  groupEnd(): Promise<void>;
}
export interface Tracing extends RequestTracing {
  startHar(path: string, options?: {
    content?: 'omit' | 'embed' | 'attach'; mode?: 'full' | 'minimal'; urlFilter?: string | RegExp; resourcesDir?: string;
  }): Promise<AsyncDisposable>;
  stopHar(): Promise<void>;
}

type ClockTime = number | string | Date;
type ClockTicks = number | string;
export interface Clock {
  install(options?: { time?: ClockTime }): Promise<void>;
  fastForward(ticks: ClockTicks): Promise<void>;
  runFor(ticks: ClockTicks): Promise<void>;
  pauseAt(time: ClockTime): Promise<void>;
  resume(): Promise<void>;
  setFixedTime(time: ClockTime): Promise<void>;
  setSystemTime(time?: ClockTime): Promise<void>;
}

type SelectorAction<Method extends (...args: any[]) => unknown> =
  (selector: string, ...args: WithStrict<Parameters<Method>>) => ReturnType<Method>;
type WithStrict<Args extends any[]> = {
  [Index in keyof Args]: Args[Index] extends Timed | undefined ? Args[Index] & { strict?: boolean } : Args[Index];
};
type InitScript<Arg> = string | { path?: string; content?: string } | ((arg: Arg) => unknown);

export interface Download {
  page(): Page;
  url(): string;
  suggestedFilename(): string;
  path(): Promise<string>;
  failure(): Promise<string | null>;
  saveAs(path: string): Promise<void>;
  createReadStream(): Promise<Readable>;
  cancel(): Promise<void>;
  delete(): Promise<void>;
}
export interface Dialog {
  page(): Page;
  type(): string;
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}
export interface ConsoleMessage {
  page(): Page;
  worker(): Worker | null;
  type(): string;
  text(): string;
  args(): JSHandle[];
  location(): { url: string; line: number; column: number; lineNumber: number; columnNumber: number };
  /** Milliseconds since the Unix epoch. */
  timestamp(): number;
}
export interface WebError {
  page(): Page;
  error(): Error;
  location(): { url: string; line: number; column: number };
}
export interface FileChooser {
  page(): Page;
  isMultiple(): boolean;
  element(): ElementHandle;
  setFiles(files: Parameters<Locator['setInputFiles']>[0]): Promise<void>;
}
export interface Request {
  url(): string;
  method(): string;
  resourceType(): string;
  headers(): Record<string, string>;
  allHeaders(): Promise<Record<string, string>>;
  headersArray(): Promise<HeaderEntry[]>;
  headerValue(name: string): Promise<string | null>;
  postData(): string | null;
  postDataBuffer(): Buffer | null;
  postDataJSON(): any;
  isNavigationRequest(): boolean;
  redirectedFrom(): Request | null;
  redirectedTo(): Request | null;
  failure(): { errorText: string } | null;
  response(): Promise<Response | null>;
  existingResponse(): Response | null;
  frame(): Frame;
  serviceWorker(): Worker | null;
  sizes(): Promise<{ requestBodySize: number; requestHeadersSize: number; responseBodySize: number; responseHeadersSize: number }>;
  timing(): ResourceTiming;
}
interface HeaderEntry { name: string; value: string }
/** Milliseconds from `startTime`, or -1 when a phase did not happen. `startTime` counts from the Unix epoch. */
interface ResourceTiming {
  startTime: number; domainLookupStart: number; domainLookupEnd: number; connectStart: number; secureConnectionStart: number;
  connectEnd: number; requestStart: number; responseStart: number; responseEnd: number;
}
interface SecurityDetails { issuer?: string; protocol?: string; subjectName?: string; validFrom?: number; validTo?: number }

interface EventSource<Events> {
  on<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  once<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  addListener<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  prependListener<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  off<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  removeListener<Event extends keyof Events>(event: Event, listener: (value: Events[Event]) => unknown): this;
  waitForEvent<Event extends keyof Events>(
    event: Event, options?: EventPredicate<Events[Event]>
      | (Timed & { predicate?: EventPredicate<Events[Event]>; signal?: AbortSignal })
  ): Promise<Events[Event]>;
}
interface ListenerRemoval {
  removeAllListeners(event?: string): this;
  removeAllListeners(event: string | undefined, options: { behavior?: 'wait' | 'ignoreErrors' | 'default' }): Promise<void>;
}

export interface Worker extends EventSource<{ close: Worker; console: ConsoleMessage }> {
  url(): string;
  evaluate: Frame['evaluate'];
  evaluateHandle: Frame['evaluateHandle'];
}
export interface WebSocket extends EventSource<{
  close: WebSocket; socketerror: string;
  framereceived: { payload: string | Buffer }; framesent: { payload: string | Buffer };
}> {
  url(): string;
  isClosed(): boolean;
}

interface SharedEvents {
  console: ConsoleMessage;
  dialog: Dialog;
  dialogclosed: Dialog;
  download: Download;
  frameattached: Frame;
  framedetached: Frame;
  framenavigated: Frame;
  request: Request;
  requestfailed: Request;
  requestfinished: Request;
  response: Response;
  websocket: WebSocket;
}
interface PageEvents extends SharedEvents {
  close: Page;
  crash: Page;
  domcontentloaded: Page;
  filechooser: FileChooser;
  load: Page;
  pageerror: Error;
  popup: Page;
  worker: Worker;
}
interface ContextEvents extends SharedEvents {
  close: BrowserContext;
  page: Page;
  pageclose: Page;
  pageload: Page;
  weberror: WebError;
  serviceworker: Worker;
}

type EventPredicate<Event> = (value: Event) => boolean | Promise<boolean>;

type URLMatch = string | RegExp | ((url: URL) => boolean) | { test(url: string): boolean };

interface ResponseMetadata {
  url(): string;
  status(): number;
  statusText(): string;
  ok(): boolean;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<any>;
}
export interface Response extends ResponseMetadata {
  allHeaders(): Promise<Record<string, string>>;
  headersArray(): Promise<HeaderEntry[]>;
  headerValue(name: string): Promise<string | null>;
  headerValues(name: string): Promise<string[]>;
  fromServiceWorker(): boolean;
  httpVersion(): Promise<string>;
  securityDetails(): Promise<SecurityDetails | null>;
  serverAddr(): Promise<{ ipAddress: string; port: number } | null>;
  request(): Request;
  frame(): Frame;
  finished(): Promise<Error | null>;
}

/** A call that can be undone. */
export interface Disposable {
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export interface Video {
  path(): Promise<string>;
  saveAs(path: string): Promise<void>;
  delete(): Promise<void>;
}
export interface ScreencastFrame {
  data: Buffer;
  timestamp: number;
  viewportWidth: number;
  viewportHeight: number;
}
export interface ScreencastActions {
  cursor?: 'none' | 'pointer';
  duration?: number;
  fontSize?: number;
  position?: 'top-left' | 'top' | 'top-right' | 'bottom-left' | 'bottom' | 'bottom-right';
  style?: { point?: string; highlight?: string; title?: string };
}
export interface Screencast {
  start(options?: {
    path?: string; size?: { width: number; height: number }; fps?: number; quality?: number;
    onFrame?: (frame: ScreencastFrame) => unknown;
  }): Promise<Disposable>;
  stop(): Promise<void>;
  showActions(options?: ScreencastActions): Promise<Disposable>;
  hideActions(): Promise<void>;
  showOverlays(): Promise<void>;
  hideOverlays(): Promise<void>;
  showChapter(title: string, options?: { description?: string; duration?: number }): Promise<void>;
  showOverlay(html: string, options?: { duration?: number }): Promise<Disposable>;
}
interface BindingSource { context: BrowserContext; page: Page; frame: Frame }
interface Bindings {
  exposeFunction(name: string, callback: Function): Promise<Disposable>;
  exposeBinding(name: string, callback: (source: BindingSource, ...args: any[]) => any): Promise<Disposable>;
}
type ElementFor<Selector extends string> = Selector extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[Selector] : HTMLElement | SVGElement;

export interface Page extends EventSource<PageEvents>, ListenerRemoval {}
export class Page implements Finders, AsyncDisposable, Bindings {
  exposeFunction: Bindings['exposeFunction'];
  exposeBinding: Bindings['exposeBinding'];
  addLocatorHandler(locator: Locator, handler: (locator: Locator) => Promise<any>, options?: { times?: number; noWaitAfter?: boolean }): Promise<void>;
  removeLocatorHandler(locator: Locator): Promise<void>;
  addScriptTag(options?: { url?: string; path?: string; content?: string; type?: string }): Promise<ElementHandle<HTMLScriptElement>>;
  waitForNavigation(options?: NavigationOptions & { url?: string | RegExp | ((url: URL) => boolean); signal?: AbortSignal }): Promise<Response | null>;
  waitForSelector<Selector extends string>(selector: Selector, options?: Timed & { state?: 'attached' | 'visible'; strict?: boolean }): Promise<ElementHandle<ElementFor<Selector>>>;
  waitForSelector<Selector extends string>(selector: Selector, options: Timed & { state?: 'attached' | 'detached' | 'visible' | 'hidden'; strict?: boolean }): Promise<ElementHandle<ElementFor<Selector>> | null>;
  waitForRequest(
    urlOrPredicate: string | RegExp | ((request: Request) => boolean | Promise<boolean>), options?: Timed & { signal?: AbortSignal }
  ): Promise<Request>;
  private constructor();
  [Symbol.asyncDispose](): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  opener(): Promise<Page | null>;
  workers(): Worker[];
  requests(): Promise<Request[]>;
  consoleMessages(options?: { filter?: 'all' | 'since-navigation' }): Promise<ConsoleMessage[]>;
  clearConsoleMessages(): Promise<void>;
  pageErrors(options?: { filter?: 'all' | 'since-navigation' }): Promise<Error[]>;
  clearPageErrors(): Promise<void>;
  readonly clock: Clock;
  readonly screencast: Screencast;
  video(): Video | null;
  readonly request: APIRequestContext;
  readonly coverage: Coverage;
  readonly localStorage: WebStorage;
  readonly sessionStorage: WebStorage;
  requestGC(): Promise<void>;
  readonly webmcp: WebMCP;
  pause(): Promise<void>;
  pickLocator(): Promise<Locator>;
  cancelPickLocator(): Promise<void>;
  hideHighlight(): Promise<void>;
  keyboard: {
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    press(key: string, options?: { delay?: number }): Promise<void>;
    type(text: string, options?: { delay?: number }): Promise<void>;
    insertText(text: string): Promise<void>;
  };
  mouse: Mouse;
  touchscreen: { tap(x: number, y: number): Promise<void> };
  context(): BrowserContext;
  route: Routing['route'];
  unroute: Routing['unroute'];
  unrouteAll: Routing['unrouteAll'];
  routeFromHAR: Routing['routeFromHAR'];
  emulateMedia(options?: {
    media?: 'screen' | 'print' | null; colorScheme?: ColorScheme; reducedMotion?: ReducedMotion;
    forcedColors?: 'active' | 'none' | null; contrast?: 'no-preference' | 'more' | null;
  }): Promise<void>;
  viewportSize(): { width: number; height: number } | null;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  addInitScript<Arg>(script: InitScript<Arg>, arg?: Arg): Promise<Disposable>;
  waitForTimeout(timeout: number): Promise<void>;
  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: Response) => boolean | Promise<boolean>),
    options?: Timed & { signal?: AbortSignal }
  ): Promise<Response>;
  waitForFunction: Frame['waitForFunction'];
  locator: Finders['locator'];
  /** Without a selector, looks in the page and in every frame of it. */
  frameLocator(selector?: string): FrameLocator;
  ariaSnapshot(options?: AriaSnapshotOptions): Promise<string>;
  ariaSnapshotJSON(options?: AriaSnapshotOptions): Promise<AriaSnapshotNode[]>;
  getByRef(ref: string): Locator;
  getByRole: Finders['getByRole'];
  getByLabel: Finders['getByLabel'];
  getByText: Finders['getByText'];
  getByPlaceholder: Finders['getByPlaceholder'];
  getByTestId: Finders['getByTestId'];
  getByAltText: Finders['getByAltText'];
  getByTitle: Finders['getByTitle'];
  click: SelectorAction<Locator['click']>;
  dblclick: SelectorAction<Locator['dblclick']>;
  dispatchEvent: SelectorAction<Locator['dispatchEvent']>;
  hover: SelectorAction<Locator['hover']>;
  focus: SelectorAction<Locator['focus']>;
  fill: SelectorAction<Locator['fill']>;
  type: SelectorAction<Locator['type']>;
  press: SelectorAction<Locator['press']>;
  setInputFiles: SelectorAction<Locator['setInputFiles']>;
  check: SelectorAction<Locator['check']>;
  uncheck: SelectorAction<Locator['uncheck']>;
  selectOption: SelectorAction<Locator['selectOption']>;
  textContent: SelectorAction<Locator['textContent']>;
  innerText: SelectorAction<Locator['innerText']>;
  inputValue: SelectorAction<Locator['inputValue']>;
  getAttribute: SelectorAction<Locator['getAttribute']>;
  isVisible(selector: string, options?: Timed & { strict?: boolean }): Promise<boolean>;
  isHidden(selector: string, options?: Timed & { strict?: boolean }): Promise<boolean>;
  isChecked: SelectorAction<Locator['isChecked']>;
  isDisabled: SelectorAction<Locator['isDisabled']>;
  isEditable: SelectorAction<Locator['isEditable']>;
  isEnabled: SelectorAction<Locator['isEnabled']>;
  innerHTML: SelectorAction<Locator['innerHTML']>;
  setChecked: SelectorAction<Locator['setChecked']>;
  tap: SelectorAction<Locator['tap']>;
  dragAndDrop(source: string, target: string, options?: DragOptions & { strict?: boolean }): Promise<void>;
  setContent(html: string, options?: NavigationOptions): Promise<void>;
  goto(url: string, options?: NavigationOptions & { referer?: string }): Promise<Response | null>;
  reload(options?: NavigationOptions): Promise<Response | null>;
  goBack(options?: NavigationOptions): Promise<Response | null>;
  goForward(options?: NavigationOptions): Promise<Response | null>;
  waitForLoadState(state?: 'load' | 'domcontentloaded' | 'networkidle', options?: Timed): Promise<void>;
  waitForURL(url: URLMatch, options?: NavigationOptions): Promise<void>;
  screenshot(options?: Omit<ElementScreenshotOptions, 'signal'> & {
    fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number };
  }): Promise<Buffer>;
  pdf(options?: {
    path?: string; scale?: number; displayHeaderFooter?: boolean; headerTemplate?: string; footerTemplate?: string;
    printBackground?: boolean; landscape?: boolean; pageRanges?: string; format?: string;
    width?: string | number; height?: string | number; preferCSSPageSize?: boolean;
    margin?: Partial<Record<'top' | 'right' | 'bottom' | 'left', string | number>>;
    outline?: boolean; tagged?: boolean;
  }): Promise<Buffer>;
  $(selector: string, options?: { strict?: boolean }): Promise<ElementHandle | null>;
  $$(selector: string): Promise<ElementHandle[]>;
  $eval<Result, Arg = undefined, E = any>(selector: string, fn: string | ((element: E, arg: Unboxed<Arg>) => Result), arg?: Arg): Promise<Awaited<Result>>;
  $$eval<Result, Arg = undefined, E = any>(selector: string, fn: string | ((elements: E[], arg: Unboxed<Arg>) => Result), arg?: Arg): Promise<Awaited<Result>>;
  send<Result = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<Result>;
  title(): Promise<string>;
  url(): string;
  content(): Promise<string>;
  mainFrame(): Frame;
  frames(): Frame[];
  frame(selector: string | { name?: string; url?: URLMatch }): Frame | null;
  evaluateHandle: Frame['evaluateHandle'];
  addStyleTag(options: { url?: string; path?: string; content?: string }): Promise<ElementHandle<HTMLLinkElement | HTMLStyleElement>>;
  evaluate<Result = unknown>(expression: string): Promise<Result>;
  evaluate<Result>(fn: () => Result): Promise<Awaited<Result>>;
  evaluate<Result, Arg>(fn: (arg: Unboxed<Arg>) => Result, arg: Arg): Promise<Awaited<Result>>;
  close(): Promise<void>;
}

export class Frame {
  private constructor();
  page(): Page;
  parentFrame(): Frame | null;
  childFrames(): Frame[];
  url(): string;
  name(): string;
  isDetached(): boolean;
  evaluate: Page['evaluate'];
  evaluateHandle<Result = any>(expression: string): Promise<HandleFor<Result>>;
  evaluateHandle<Result>(fn: () => Result): Promise<HandleFor<Result>>;
  evaluateHandle<Result, Arg>(fn: (arg: Unboxed<Arg>) => Result, arg: Arg): Promise<HandleFor<Result>>;
  waitForFunction<Result, Arg = undefined>(
    fn: string | ((arg: Unboxed<Arg>) => Result), arg?: Arg, options?: Timed & { polling?: number | 'raf' }
  ): Promise<HandleFor<Result>>;
  frameElement(): Promise<ElementHandle>;
  title(): Promise<string>;
  waitForTimeout(timeout: number): Promise<void>;
  content: Page['content'];
  setContent: Page['setContent'];
  goto(url: string, options?: Timed & { waitUntil?: WaitUntil; referer?: string }): Promise<Response | null>;
  /** @deprecated Use `waitForURL()`. */
  waitForNavigation(options?: Timed & { url?: URLMatch; waitUntil?: WaitUntil }): Promise<Response | null>;
  waitForSelector(selector: string, options?: Timed & { strict?: boolean; state?: 'attached' | 'visible' }): Promise<ElementHandle>;
  waitForSelector(selector: string, options: Timed & { strict?: boolean; state?: 'attached' | 'detached' | 'visible' | 'hidden' }): Promise<ElementHandle | null>;
  addScriptTag(options: { url?: string; path?: string; content?: string; type?: string }): Promise<ElementHandle<HTMLScriptElement>>;
  waitForLoadState: Page['waitForLoadState'];
  waitForURL: Page['waitForURL'];
  addStyleTag: Page['addStyleTag'];
  $: Page['$'];
  $$: Page['$$'];
  $eval: Page['$eval'];
  $$eval: Page['$$eval'];
  locator: Locator['locator'];
  frameLocator: Page['frameLocator'];
  getByRole: Locator['getByRole'];
  getByText: Locator['getByText'];
  getByLabel: Locator['getByLabel'];
  getByPlaceholder: Locator['getByPlaceholder'];
  getByTestId: Locator['getByTestId'];
  getByAltText: Locator['getByAltText'];
  getByTitle: Locator['getByTitle'];
  click(selector: string, options?: Parameters<Locator['click']>[0] & { strict?: boolean }): ReturnType<Locator['click']>;
  dblclick(selector: string, options?: Parameters<Locator['dblclick']>[0] & { strict?: boolean }): ReturnType<Locator['dblclick']>;
  hover(selector: string, options?: Parameters<Locator['hover']>[0] & { strict?: boolean }): ReturnType<Locator['hover']>;
  focus(selector: string, options?: Parameters<Locator['focus']>[0] & { strict?: boolean }): ReturnType<Locator['focus']>;
  check(selector: string, options?: Parameters<Locator['check']>[0] & { strict?: boolean }): ReturnType<Locator['check']>;
  uncheck(selector: string, options?: Parameters<Locator['uncheck']>[0] & { strict?: boolean }): ReturnType<Locator['uncheck']>;
  textContent(selector: string, options?: Parameters<Locator['textContent']>[0] & { strict?: boolean }): ReturnType<Locator['textContent']>;
  innerText(selector: string, options?: Parameters<Locator['innerText']>[0] & { strict?: boolean }): ReturnType<Locator['innerText']>;
  innerHTML(selector: string, options?: Parameters<Locator['innerHTML']>[0] & { strict?: boolean }): ReturnType<Locator['innerHTML']>;
  inputValue(selector: string, options?: Parameters<Locator['inputValue']>[0] & { strict?: boolean }): ReturnType<Locator['inputValue']>;
  fill(selector: string, value: string, options?: Parameters<Locator['fill']>[1] & { strict?: boolean }): ReturnType<Locator['fill']>;
  type(selector: string, text: string, options?: Parameters<Locator['type']>[1] & { strict?: boolean }): ReturnType<Locator['type']>;
  press(selector: string, key: string, options?: Parameters<Locator['press']>[1] & { strict?: boolean }): ReturnType<Locator['press']>;
  selectOption(selector: string, values: SelectOptions, options?: Parameters<Locator['selectOption']>[1] & { strict?: boolean }): ReturnType<Locator['selectOption']>;
  setInputFiles(selector: string, files: Parameters<Locator['setInputFiles']>[0], options?: Parameters<Locator['setInputFiles']>[1] & { strict?: boolean }): ReturnType<Locator['setInputFiles']>;
  getAttribute(selector: string, name: string, options?: Parameters<Locator['getAttribute']>[1] & { strict?: boolean }): ReturnType<Locator['getAttribute']>;
  dispatchEvent(selector: string, type: string, eventInit?: Record<string, unknown>, options?: Parameters<Locator['dispatchEvent']>[2] & { strict?: boolean }): ReturnType<Locator['dispatchEvent']>;
  isVisible(selector: string, options?: Timed & { strict?: boolean }): Promise<boolean>;
  isHidden: Page['isHidden'];
  isChecked: Page['isChecked'];
  isDisabled: Page['isDisabled'];
  isEditable: Page['isEditable'];
  isEnabled: Page['isEnabled'];
  setChecked: Page['setChecked'];
  tap: Page['tap'];
}

/** The type that a page function gets for an argument, in which each handle becomes its object. */
type Unboxed<Arg> = Arg extends JSHandle<infer Value> ? Value
  : Arg extends Date | RegExp | URL | Error | ArrayBufferView | ArrayBuffer | ((...args: any[]) => unknown) ? Arg
  : Arg extends object ? { [Key in keyof Arg]: Unboxed<Arg[Key]> } : Arg;
type HandleFor<Result> = Awaited<Result> extends Node ? ElementHandle<Awaited<Result>> : JSHandle<Awaited<Result>>;

export class JSHandle<Value = any> {
  protected constructor();
  asElement(): Value extends Node ? ElementHandle<Value> : ElementHandle | null;
  evaluate<Result>(fn: string | ((value: Value) => Result)): Promise<Awaited<Result>>;
  evaluate<Result, Arg>(fn: string | ((value: Value, arg: Unboxed<Arg>) => Result), arg: Arg): Promise<Awaited<Result>>;
  evaluateHandle<Result>(fn: string | ((value: Value) => Result)): Promise<HandleFor<Result>>;
  evaluateHandle<Result, Arg>(fn: string | ((value: Value, arg: Unboxed<Arg>) => Result), arg: Arg): Promise<HandleFor<Result>>;
  jsonValue(): Promise<Value>;
  getProperty(name: string): Promise<JSHandle>;
  getProperties(): Promise<Map<string, JSHandle>>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  toString(): string;
}

export class ElementHandle<Element = any> extends JSHandle<Element> {
  asElement(): Element extends Node ? ElementHandle<Element> : ElementHandle | null;
  /** The frame inside an iframe element, or null for another element. */
  contentFrame(): Promise<Frame | null>;
  ownerFrame(): Promise<Frame | null>;
  $: Page['$'];
  $$: Page['$$'];
  $eval: Page['$eval'];
  $$eval: Page['$$eval'];
  waitForSelector: Frame['waitForSelector'];
  waitForElementState(state: 'visible' | 'hidden' | 'stable' | 'enabled' | 'disabled' | 'editable', options?: ActionOptions): Promise<void>;
  click: Locator['click'];
  dblclick: Locator['dblclick'];
  hover: Locator['hover'];
  tap: Locator['tap'];
  focus: Locator['focus'];
  check: Locator['check'];
  uncheck: Locator['uncheck'];
  setChecked: Locator['setChecked'];
  fill: Locator['fill'];
  type: Locator['type'];
  press: Locator['press'];
  selectOption: Locator['selectOption'];
  setInputFiles: Locator['setInputFiles'];
  dispatchEvent: Locator['dispatchEvent'];
  selectText: Locator['selectText'];
  scrollIntoViewIfNeeded: Locator['scrollIntoViewIfNeeded'];
  boundingBox: Locator['boundingBox'];
  screenshot: Locator['screenshot'];
  textContent: Locator['textContent'];
  innerText: Locator['innerText'];
  innerHTML: Locator['innerHTML'];
  inputValue: Locator['inputValue'];
  getAttribute: Locator['getAttribute'];
  isVisible: Locator['isVisible'];
  isHidden: Locator['isHidden'];
  isChecked: Locator['isChecked'];
  isDisabled: Locator['isDisabled'];
  isEditable: Locator['isEditable'];
  isEnabled: Locator['isEnabled'];
}

export class Locator implements Finders {
  ariaSnapshot(options?: AriaSnapshotOptions): Promise<string>;
  ariaSnapshotJSON(options?: AriaSnapshotOptions): Promise<AriaSnapshotNode[]>;
  private constructor();
  locator: Finders['locator'];
  frameLocator: Finders['frameLocator'];
  contentFrame(): FrameLocator;
  getByRole: Finders['getByRole'];
  getByLabel: Finders['getByLabel'];
  getByText: Finders['getByText'];
  getByPlaceholder: Finders['getByPlaceholder'];
  getByTestId: Finders['getByTestId'];
  getByAltText: Finders['getByAltText'];
  getByTitle: Finders['getByTitle'];
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  or(other: Locator): Locator;
  filter(options?: LocatorFilter): Locator;
  and(other: Locator): Locator;
  visible(): Locator;
  within(outer: Locator | FrameLocator): Locator;
  describe(description: string): Locator;
  description(): string | null;
  toString(): string;
  normalize(): Promise<Locator>;
  page(): Page;
  click(options?: LocatorPointerOptions & MouseOptions & { delay?: number }): Promise<void>;
  dblclick(options?: LocatorPointerOptions & { button?: MouseButton; delay?: number }): Promise<void>;
  dispatchEvent(type: string, eventInit?: Record<string, unknown>, options?: ActionOptions): Promise<void>;
  hover(options?: LocatorPointerOptions): Promise<void>;
  highlight(options?: { style?: string | Record<string, string | number> }): Promise<AsyncDisposable & { dispose(): Promise<void> }>;
  hideHighlight(): Promise<void>;
  focus(options?: ActionOptions): Promise<void>;
  boundingBox(options?: ActionOptions): Promise<{ x: number; y: number; width: number; height: number } | null>;
  scrollIntoViewIfNeeded(options?: ActionOptions): Promise<void>;
  evaluate<Result, Element = any>(fn: (element: Element) => Result): Promise<Awaited<Result>>;
  evaluate<Result, Arg, Element = any>(
    fn: (element: Element, arg: Arg) => Result, arg: Arg, options?: ActionOptions
  ): Promise<Awaited<Result>>;
  evaluateHandle<Result, Element = any>(fn: (element: Element) => Result): Promise<HandleFor<Result>>;
  evaluateHandle<Result, Arg, Element = any>(
    fn: (element: Element, arg: Unboxed<Arg>) => Result, arg: Arg, options?: Timed
  ): Promise<HandleFor<Result>>;
  elementHandle(options?: ActionOptions): Promise<ElementHandle>;
  elementHandles(): Promise<ElementHandle[]>;
  evaluateAll<Result, Element = any>(fn: (elements: Element[]) => Result): Promise<Awaited<Result>>;
  evaluateAll<Result, Arg, Element = any>(fn: (elements: Element[], arg: Arg) => Result, arg: Arg): Promise<Awaited<Result>>;
  fill(value: string, options?: ActionOptions & { force?: boolean }): Promise<void>;
  clear(options?: ActionOptions & { force?: boolean }): Promise<void>;
  blur(options?: ActionOptions): Promise<void>;
  dragTo(target: Locator, options?: DragOptions): Promise<void>;
  drop(payload: { files?: string | readonly string[] | FilePayload | readonly FilePayload[]; data?: Record<string, string> },
    options?: ActionOptions & { position?: Point }): Promise<void>;
  waitForFunction<Arg = undefined, Element = any>(
    fn: string | ((element: Element, arg: Unboxed<Arg>) => unknown), arg?: Arg, options?: ActionOptions
  ): Promise<void>;
  type(text: string, options?: ActionOptions & { delay?: number }): Promise<void>;
  pressSequentially(text: string, options?: ActionOptions & { delay?: number }): Promise<void>;
  press(key: string, options?: ActionOptions & { delay?: number }): Promise<void>;
  setInputFiles(files: string | readonly string[] | FilePayload | readonly FilePayload[], options?: ActionOptions): Promise<void>;
  check(options?: LocatorPointerOptions): Promise<void>;
  uncheck(options?: LocatorPointerOptions): Promise<void>;
  selectOption(values: SelectOptions, options?: ActionOptions & { force?: boolean }): Promise<string[]>;
  textContent(options?: ActionOptions): Promise<string | null>;
  innerText(options?: ActionOptions): Promise<string>;
  innerHTML(options?: ActionOptions): Promise<string>;
  inputValue(options?: ActionOptions): Promise<string>;
  getAttribute(name: string, options?: ActionOptions): Promise<string | null>;
  count(): Promise<number>;
  all(): Promise<Locator[]>;
  allTextContents(): Promise<string[]>;
  allInnerTexts(): Promise<string[]>;
  isVisible(): Promise<boolean>;
  isHidden(): Promise<boolean>;
  isChecked(options?: ActionOptions): Promise<boolean>;
  isDisabled(options?: ActionOptions): Promise<boolean>;
  isEditable(options?: ActionOptions): Promise<boolean>;
  isEnabled(options?: ActionOptions): Promise<boolean>;
  setChecked(checked: boolean, options?: LocatorPointerOptions): Promise<void>;
  tap(options?: LocatorPointerOptions): Promise<void>;
  selectText(options?: ActionOptions & { force?: boolean }): Promise<void>;
  screenshot(options?: ElementScreenshotOptions): Promise<Buffer>;
  waitFor(options?: ActionOptions & { state?: 'attached' | 'detached' | 'hidden' | 'visible' }): Promise<void>;
}

export class FrameLocator implements Finders {
  private constructor();
  locator: Finders['locator'];
  frameLocator: Finders['frameLocator'];
  getByRole: Finders['getByRole'];
  getByLabel: Finders['getByLabel'];
  getByText: Finders['getByText'];
  getByPlaceholder: Finders['getByPlaceholder'];
  getByTestId: Finders['getByTestId'];
  getByAltText: Finders['getByAltText'];
  getByTitle: Finders['getByTitle'];
  first(): FrameLocator;
  last(): FrameLocator;
  nth(index: number): FrameLocator;
  owner(): Locator;
}

interface AsymmetricMatcher { asymmetricMatch(actual: unknown): boolean }
interface AsymmetricMatchers {
  any(sample: unknown): AsymmetricMatcher;
  anything(): AsymmetricMatcher;
  arrayContaining(sample: readonly unknown[]): AsymmetricMatcher;
  arrayOf(sample: unknown): AsymmetricMatcher;
  closeTo(sample: number, precision?: number): AsymmetricMatcher;
  objectContaining(sample: object): AsymmetricMatcher;
  stringContaining(sample: string): AsymmetricMatcher;
  stringMatching(sample: Text): AsymmetricMatcher;
}
interface GenericAssertions<R> {
  toMatchSnapshot(nameOrOptions?: SnapshotName | (SnapshotComparisonOptions & { name?: SnapshotName }), options?: SnapshotComparisonOptions): R;
  toBe(value: unknown): R;
  toBeCloseTo(expected: number, numDigits?: number): R;
  toBeDefined(): R;
  toBeFalsy(): R;
  toBeGreaterThan(value: number | bigint): R;
  toBeGreaterThanOrEqual(value: number | bigint): R;
  toBeInstanceOf(value: Function): R;
  toBeLessThan(value: number | bigint): R;
  toBeLessThanOrEqual(value: number | bigint): R;
  toBeNaN(): R;
  toBeNull(): R;
  toBeTruthy(): R;
  toBeUndefined(): R;
  toContain(value: unknown): R;
  toContainEqual(value: unknown): R;
  toEqual(value: unknown): R;
  toHaveLength(length: number): R;
  toHaveProperty(keyPath: string | readonly string[], value?: unknown): R;
  toMatch(value: Text): R;
  toMatchObject(value: object): R;
  toStrictEqual(value: unknown): R;
  toThrow(expected?: unknown): R;
  toThrowError(expected?: unknown): R;
}
type AssertionOptions = Timed & { signal?: AbortSignal };
type SnapshotName = string | readonly string[];
type SnapshotComparisonOptions = { threshold?: number; maxDiffPixels?: number; maxDiffPixelRatio?: number };
type ScreenshotAssertionOptions = Omit<ElementScreenshotOptions, 'path' | 'type' | 'quality'> & SnapshotComparisonOptions & {
  name?: SnapshotName; fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number };
  stylePath?: string | readonly string[];
};
type CaseOptions = AssertionOptions & { ignoreCase?: boolean };
type TextAssertionOptions = CaseOptions & { useInnerText?: boolean };
interface LocatorAssertions {
  toBeAttached(options?: AssertionOptions & { attached?: boolean }): Promise<void>;
  toBeChecked(options?: AssertionOptions & { checked?: boolean; indeterminate?: boolean }): Promise<void>;
  toBeDisabled(options?: AssertionOptions): Promise<void>;
  toBeEditable(options?: AssertionOptions & { editable?: boolean }): Promise<void>;
  toBeEmpty(options?: AssertionOptions): Promise<void>;
  toBeEnabled(options?: AssertionOptions & { enabled?: boolean }): Promise<void>;
  toBeFocused(options?: AssertionOptions): Promise<void>;
  toBeHidden(options?: AssertionOptions): Promise<void>;
  toBeInViewport(options?: AssertionOptions & { ratio?: number }): Promise<void>;
  toBeVisible(options?: AssertionOptions & { visible?: boolean }): Promise<void>;
  toContainClass(value: string | readonly string[], options?: AssertionOptions): Promise<void>;
  toContainText(text: Text | readonly Text[], options?: TextAssertionOptions): Promise<void>;
  toHaveAccessibleDescription(description: Text, options?: CaseOptions): Promise<void>;
  toHaveAccessibleErrorMessage(message: Text, options?: CaseOptions): Promise<void>;
  toHaveAccessibleName(name: Text, options?: CaseOptions): Promise<void>;
  toHaveAttribute(name: string, value: Text, options?: CaseOptions): Promise<void>;
  toHaveAttribute(name: string, options?: AssertionOptions): Promise<void>;
  toHaveClass(value: Text | readonly Text[], options?: AssertionOptions): Promise<void>;
  toHaveCount(count: number, options?: AssertionOptions): Promise<void>;
  toHaveCSS(name: string, value: Text, options?: AssertionOptions & { pseudo?: 'before' | 'after' }): Promise<void>;
  toHaveId(id: Text, options?: AssertionOptions): Promise<void>;
  toHaveJSProperty(name: string, value: unknown, options?: AssertionOptions): Promise<void>;
  toHaveRole(role: string, options?: AssertionOptions): Promise<void>;
  toHaveText(text: Text | readonly Text[], options?: TextAssertionOptions): Promise<void>;
  toHaveValue(value: Text, options?: AssertionOptions): Promise<void>;
  toHaveValues(values: readonly Text[], options?: AssertionOptions): Promise<void>;
  toMatchAriaSnapshot(expected: string, options?: AssertionOptions): Promise<void>;
  toMatchAriaSnapshot(options?: AssertionOptions & { name?: string }): Promise<void>;
  toHaveScreenshot(nameOrOptions?: SnapshotName | ScreenshotAssertionOptions, options?: ScreenshotAssertionOptions): Promise<void>;
}
interface PageAssertions {
  toMatchAriaSnapshot(expected: string, options?: AssertionOptions): Promise<void>;
  toMatchAriaSnapshot(options?: AssertionOptions & { name?: string }): Promise<void>;
  toHaveScreenshot(nameOrOptions?: SnapshotName | ScreenshotAssertionOptions, options?: ScreenshotAssertionOptions): Promise<void>;
  toHaveTitle(title: Text, options?: AssertionOptions): Promise<void>;
  toHaveURL(url: Text | { test(url: string): boolean } | ((url: URL) => boolean), options?: CaseOptions): Promise<void>;
}
interface APIResponseAssertions {
  toBeOK(): Promise<void>;
}
interface FunctionAssertions {
  toPass(options?: Timed & { intervals?: readonly number[] }): Promise<void>;
}
type BasicAssertions<R> = Pick<GenericAssertions<R>, 'toBe' | 'toBeDefined' | 'toBeFalsy' | 'toBeNull' | 'toBeTruthy' | 'toBeUndefined'>;
type SpecificAssertions<R, T> = T extends Page ? PageAssertions & BasicAssertions<R>
  : T extends Locator ? LocatorAssertions & BasicAssertions<R>
  : T extends APIResponse ? APIResponseAssertions & BasicAssertions<R>
  : GenericAssertions<R> & (T extends Function ? FunctionAssertions : {});
type IfAny<T, Yes, No> = 0 extends (1 & T) ? Yes : No;
type CustomAssertion<F, R> = F extends (first: any, ...args: infer Rest) => infer Result
  ? (...args: Rest) => Result extends PromiseLike<unknown> ? Promise<void> : R : never;
type CustomAssertions<Custom, R, T> = {
  [Key in keyof Custom as Custom[Key] extends (actual: T, ...rest: any[]) => any ? Key : never]: CustomAssertion<Custom[Key], R>;
};
type BoundAssertions<R, T, Custom> = {
  readonly not: BoundAssertions<R, T, Custom>;
  readonly resolves: BoundAssertions<Promise<void>, Awaited<T>, Custom>;
  readonly rejects: BoundAssertions<Promise<void>, any, Custom>;
} & IfAny<T, PageAssertions & LocatorAssertions & APIResponseAssertions & FunctionAssertions & GenericAssertions<R> & CustomAssertions<Custom, R, any>,
  SpecificAssertions<R, T> & CustomAssertions<Custom, R, T>>;
type PollAssertions<T, Custom> = { readonly not: PollAssertions<T, Custom> }
  & GenericAssertions<Promise<void>> & CustomAssertions<Custom, Promise<void>, T>;

type MatcherHintColor = (text: string) => string;
export interface MatcherHintOptions {
  comment?: string; expectedColor?: MatcherHintColor; isDirectExpectCall?: boolean; isNot?: boolean; promise?: string;
  receivedColor?: MatcherHintColor; secondArgument?: string; secondArgumentColor?: MatcherHintColor;
}
export interface ExpectMatcherUtils {
  matcherHint(matcherName: string, received: unknown, expected: unknown, options?: MatcherHintOptions): string;
  printDiffOrStringify(expected: unknown, received: unknown, expectedLabel: string, receivedLabel: string, expand: boolean): string;
  printExpected(value: unknown): string;
  printReceived(value: unknown): string;
  printWithType<T>(name: string, value: T, print: (value: T) => string): string;
  diff(a: unknown, b: unknown): string | null;
  stringify(value: unknown, maxDepth?: number, maxWidth?: number): string;
}
export interface ExpectMatcherState {
  isNot: boolean; promise: 'rejects' | 'resolves' | ''; utils: ExpectMatcherUtils; timeout: number;
}
export interface MatcherReturnType {
  message: () => string; pass: boolean; name?: string; expected?: unknown; actual?: any; log?: string[]; timeout?: number;
}
type CustomMatcher = (this: ExpectMatcherState, actual: any, ...args: any[]) => MatcherReturnType | Promise<MatcherReturnType>;
export interface Expect<Custom = {}> extends AsymmetricMatchers {
  <T = unknown>(actual: T, messageOrOptions?: string | { message?: string }): BoundAssertions<void, T, Custom>;
  readonly soft: Expect<Custom>;
  readonly not: Omit<AsymmetricMatchers, 'any' | 'anything'>;
  poll<T = unknown>(probe: () => T | Promise<T>, messageOrOptions?: string | { message?: string; timeout?: number; intervals?: readonly number[] }): PollAssertions<T, Custom>;
  extend<More extends Record<string, CustomMatcher>>(matchers: More): Expect<Custom & More>;
  configure(configuration: { message?: string; timeout?: number; soft?: boolean }): Expect<Custom>;
  getState(): unknown;
}
export const expect: Expect;
type MergedMatchers<List> = List extends [Expect<infer Custom>, ...infer Rest] ? Custom & MergedMatchers<Rest> : {};
export function mergeExpects<List extends any[]>(...expects: List): Expect<MergedMatchers<List>>;

export type TestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
export interface TestAnnotation {
  type: string;
  description?: string;
  location?: { file: string; line: number; column: number };
}
export interface TestError { message?: string; stack?: string; value?: string; cause?: TestError }
interface Modifier {
  (): void;
  (condition: unknown, description?: string): void;
}
export interface TestInfo {
  workerIndex: number;
  parallelIndex: number;
  repeatEachIndex: number;
  testId: string;
  title: string;
  titlePath: string[];
  file: string;
  line: number;
  column: number;
  fn: Function;
  tags: string[];
  locks: string[];
  retry: number;
  timeout: number;
  duration: number;
  status?: TestStatus;
  expectedStatus: TestStatus;
  annotations: TestAnnotation[];
  attachments: { name: string; contentType: string; path?: string; body?: Buffer }[];
  error?: TestError;
  errors: TestError[];
  config: Record<string, any>;
  project: Record<string, any> & { name: string; use: RunnerUseOptions & Record<string, any> };
  outputDir: string;
  snapshotDir: string;
  snapshotSuffix: string;
  attach(name: string, options?: AttachOptions): Promise<void>;
  outputPath(...segments: string[]): string;
  snapshotPath(...name: string[]): string;
  snapshotPath(...nameAndOptions: [...string[], { kind?: 'snapshot' | 'screenshot' | 'aria' }]): string;
  setTimeout(timeout: number): void;
  skip: Modifier;
  fixme: Modifier;
  fail: Modifier;
  slow: Modifier;
}

type Body<Fixtures> = (fixtures: Fixtures, testInfo: TestInfo) => unknown;
export interface StorageState {
  cookies: {
    name: string; value: string; domain: string; path: string; expires: number;
    httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None'; partitionKey?: string;
  }[];
  origins: { origin: string; localStorage: { name: string; value: string }[]; indexedDB?: unknown[]; opfs?: unknown[] }[];
}
export type Cookie = StorageState['cookies'][number];
export type CookieParam = Pick<Cookie, 'name' | 'value'> & Partial<Cookie> & { url?: string };
export interface HTTPCredentials {
  username: string;
  password: string;
  origin?: string;
  send?: 'unauthorized' | 'always';
}
interface APIRequestPolicy extends Timed {
  failOnStatusCode?: boolean;
  ignoreHTTPSErrors?: boolean;
  maxRedirects?: number;
}
export interface APIRequestContextOptions extends APIRequestPolicy {
  baseURL?: string;
  extraHTTPHeaders?: Record<string, string>;
  storageState?: string | Partial<StorageState>;
}
type ParametersRecord = Record<string, string | number | boolean>;
export interface APIRequestOptions extends APIRequestPolicy {
  headers?: Record<string, string>;
  maxRetries?: number;
  signal?: AbortSignal;
  params?: ParametersRecord | URLSearchParams | string;
  data?: string | Buffer | object | number | boolean | null;
  form?: ParametersRecord | URLSearchParams | FormData | string;
  multipart?: Record<string, string | number | boolean | Blob | FilePayload | Readable> | FormData;
}
export interface APIResponse extends ResponseMetadata, AsyncDisposable {
  headersArray(): HeaderEntry[];
  timing(): ResourceTiming;
  serverAddr(): Promise<{ ipAddress: string; port: number } | null>;
  securityDetails(): Promise<SecurityDetails | null>;
  dispose(): Promise<void>;
}
export interface APIRequestContext extends AsyncDisposable, Pick<BrowserContext, 'cookies' | 'addCookies' | 'clearCookies'> {
  readonly tracing: RequestTracing;
  get(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  post(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  put(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  patch(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  delete(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  head(url: string | URL, options?: APIRequestOptions): Promise<APIResponse>;
  fetch(urlOrRequest: string | URL | Request, options?: APIRequestOptions & { method?: string }): Promise<APIResponse>;
  storageState(options?: { path?: string }): Promise<StorageState>;
  dispose(options?: { reason?: string }): Promise<void>;
}
interface SelectorEngine {
  query(root: Document | Element | ShadowRoot, selector: string): Element | null | undefined;
  queryAll(root: Document | Element | ShadowRoot, selector: string): Element[];
}
export const selectors: {
  register(name: string, script: string | (() => Pick<SelectorEngine, 'queryAll'>) | { path?: string; content?: string },
    options?: { contentScript?: boolean }): Promise<void>;
  setTestIdAttribute(attributeName: string): void;
};
export const request: { newContext(options?: APIRequestContextOptions): Promise<APIRequestContext> };

export interface Geolocation { latitude: number; longitude: number; accuracy?: number }
type ScreenshotMode = 'off' | 'on' | 'only-on-failure' | 'on-first-failure';
type VideoMode = 'off' | 'on' | 'retain-on-failure' | 'on-first-retry';
type TraceMode = VideoMode | 'on-all-retries' | 'retain-on-first-failure' | 'retain-on-failure-and-retries';
export interface RunnerUseOptions {
  viewport?: { width: number; height: number } | null;
  screenshot?: ScreenshotMode | ({ mode: ScreenshotMode; fullPage?: boolean } & Pick<ElementScreenshotOptions,
    'omitBackground' | 'animations' | 'caret' | 'scale' | 'style' | 'mask' | 'maskColor' | 'timeout'>);
  trace?: TraceMode | { mode: TraceMode; screenshots?: boolean; snapshots?: boolean; sources?: boolean; attachments?: boolean };
  video?: VideoMode | { mode: VideoMode; size?: { width: number; height: number } };
  recordVideo?: { dir: string; size?: { width: number; height: number }; fps?: number; showActions?: ScreencastActions };
  timezoneId?: string;
  isMobile?: boolean;
  javaScriptEnabled?: boolean;
  geolocation?: Geolocation;
  permissions?: readonly string[];
  userAgent?: string;
  locale?: string;
  offline?: boolean;
  deviceScaleFactor?: number;
  hasTouch?: boolean;
  screen?: { width: number; height: number };
  defaultBrowserType?: DeviceDescriptor['defaultBrowserType'];
  baseURL?: string;
  colorScheme?: ColorScheme;
  reducedMotion?: ReducedMotion;
  storageState?: string | Partial<StorageState>;
  headless?: boolean;
  extraHTTPHeaders?: Record<string, string>;
  ignoreHTTPSErrors?: boolean;
  httpCredentials?: HTTPCredentials | HTTPCredentials[];
  navigationTimeout?: number;
  /** Uses a shared browser, as `chromium.connect()` does, instead of launching one. Top-level in the file only. */
  connectOptions?: ConnectOptions & { wsEndpoint: string };
  /** Browser launch options; replaces the config's launchOptions for the file. Top-level in the file only. */
  launchOptions?: Pick<LaunchOptions, 'args' | 'channel' | 'chromiumSandbox' | 'env' | 'executablePath'
    | 'ignoreDefaultArgs' | 'timeout' | 'headless'> & {
      artifactsDir?: string;
      downloadsPath?: string;
      proxy?: { server: string; bypass?: string; username?: string; password?: string };
      slowMo?: number;
    };
  /** Installed browser to run; replaces the config's channel for the file. Top-level in the file only. */
  channel?: LaunchOptions['channel'];
  /** Makes selector-based page methods throw when more than one element matches. */
  strictSelectors?: boolean;
  /** The attribute that `getByTestId` reads. Separate several names with commas. */
  testIdAttribute?: string;
}
export interface Coverage {
  startJSCoverage(options?: { resetOnNavigation?: boolean; reportAnonymousScripts?: boolean }): Promise<void>;
  stopJSCoverage(): Promise<{
    url: string; scriptId: string; source?: string;
    functions: { functionName: string; isBlockCoverage: boolean; ranges: { count: number; startOffset: number; endOffset: number }[] }[];
  }[]>;
  startCSSCoverage(options?: { resetOnNavigation?: boolean }): Promise<void>;
  stopCSSCoverage(): Promise<{ url: string; text?: string; ranges: { start: number; end: number }[] }[]>;
}
export interface VirtualCredential {
  id: string;
  rpId: string;
  userHandle: string;
  privateKey: string;
  publicKey: string;
  signCount: number;
}
export interface Credentials {
  install(): Promise<void>;
  create(rpId: string, options?: Partial<Omit<VirtualCredential, 'rpId'>>): Promise<VirtualCredential>;
  get(options?: { id?: string; rpId?: string }): Promise<VirtualCredential[]>;
  delete(id: string): Promise<void>;
}
export interface Debugger {
  pausedDetails(): { location: { file: string; line?: number; column?: number }; title: string } | null;
  requestPause(): Promise<void>;
  resume(): Promise<void>;
  next(): Promise<void>;
  runTo(location: { file: string; line?: number; column?: number }): Promise<void>;
  on(event: 'pausedstatechanged', listener: () => void): this;
  once(event: 'pausedstatechanged', listener: () => void): this;
  off(event: 'pausedstatechanged', listener: () => void): this;
}
export interface WebMCPTool {
  name: string;
  description: string;
  inputSchema?: object;
  annotations?: { readOnly?: boolean; untrustedContent?: boolean; consequential?: boolean };
}
export interface WebMCP {
  tools(options?: { timeout?: number }): Promise<WebMCPTool[]>;
  callTool(name: string, input?: any, options?: { timeout?: number }): Promise<any>;
}
export interface WebStorage {
  items(): Promise<{ name: string; value: string }[]>;
  getItem(name: string): Promise<string | null>;
  setItem(name: string, value: string): Promise<void>;
  removeItem(name: string): Promise<void>;
  clear(): Promise<void>;
}
export interface CDPSession extends EventEmitter {
  send(method: string, params?: object, options?: { timeout?: number; signal?: AbortSignal }): Promise<any>;
  detach(): Promise<void>;
}
export interface BrowserType {
  name(): string;
}
export const errors: { TimeoutError: new (message?: string) => Error };

export interface Browser extends AsyncDisposable, EventSource<{ context: BrowserContext; disconnected: Browser }>, ListenerRemoval {
  browserType(): BrowserType;
  contexts(): BrowserContext[];
  isConnected(): boolean;
  version(): string;
  newBrowserCDPSession(): Promise<CDPSession>;
  startTracing(page?: Page, options?: { path?: string; screenshots?: boolean; categories?: string[] }): Promise<void>;
  stopTracing(): Promise<Buffer>;
  /** Shares a browser that the test launched, so that `chromium.connect()` can use it. */
  bind(title: string, options?: { host?: string; port?: number; wsPath?: string }): Promise<{ endpoint: string }>;
  unbind(): Promise<void>;
  close(options?: { reason?: string }): Promise<void>;
  newContext(options?: Omit<RunnerUseOptions, 'headless' | 'launchOptions' | 'channel' | 'connectOptions'>): Promise<BrowserContext>;
  newPage(options?: Omit<RunnerUseOptions, 'headless' | 'launchOptions' | 'channel' | 'connectOptions'>): Promise<Page>;
}
export type BrowserLaunchOptions = NonNullable<RunnerUseOptions['launchOptions']> & Pick<RunnerUseOptions, 'channel'>;
export interface ConnectOptions {
  /** Comma-separated rules for client-side network access through a Playwright server, e.g. `<loopback>`, `*.test:8080`, or `*`. */
  exposeNetwork?: string;
  headers?: Record<string, string>;
  slowMo?: number;
  timeout?: number;
}
export interface ConnectOverCDPOptions extends Omit<ConnectOptions, 'exposeNetwork'> { artifactsDir?: string; isLocal?: boolean; noDefaults?: boolean }
export interface BrowserServer extends EventEmitter, AsyncDisposable {
  process(): ChildProcess;
  wsEndpoint(): string;
  close(): Promise<void>;
  kill(): Promise<void>;
}
export interface AttachedBrowser extends Browser {
  /** Closes owned contexts and detaches from the external browser. */
  close(): Promise<void>;
}
export interface RunnerLaunchOptions extends Pick<LaunchOptions, 'headless' | 'executablePath' | 'args' | 'timeout'> {
  channel?: string;
  env?: Record<string, string | undefined>;
  ignoreDefaultArgs?: boolean | string[];
  chromiumSandbox?: boolean;
  proxy?: { server: string; bypass?: string; username?: string; password?: string };
}
export const chromium: BrowserType & {
  name(): 'chromium';
  launch(options?: RunnerLaunchOptions & BrowserLaunchOptions): Promise<AttachedBrowser>;
  executablePath(): string;
  launchPersistentContext(userDataDir: string, options?: RunnerLaunchOptions & BrowserLaunchOptions & Omit<RunnerUseOptions, 'launchOptions' | 'channel' | 'connectOptions'>): Promise<BrowserContext>;
  launchServer(options?: RunnerLaunchOptions & BrowserLaunchOptions & { host?: string; port?: number; wsPath?: string }): Promise<BrowserServer>;
  /** Connects to a browser that `launchServer()` or `browser.bind()` shares, in Bloodwright or in Playwright. Only Chromium works. */
  connect(endpoint: string, options?: ConnectOptions & { launchOptions?: BrowserLaunchOptions }): Promise<Browser>;
  connect(options: ConnectOptions & { launchOptions?: BrowserLaunchOptions; wsEndpoint: string }): Promise<Browser>;
  /** Attaches to an explicit HTTP(S) discovery URL or browser-level WS(S) endpoint. */
  connectOverCDP(endpoint: string, options?: ConnectOverCDPOptions): Promise<AttachedBrowser>;
  connectOverCDP(options: ConnectOverCDPOptions & { endpointURL: string }): Promise<AttachedBrowser>;
};
/** The value of the `playwright` fixture. */
export interface PlaywrightLibrary {
  chromium: typeof chromium;
  firefox: { name(): 'firefox'; launch(): Promise<never> };
  webkit: { name(): 'webkit'; launch(): Promise<never> };
  devices: typeof devices;
  request: typeof request;
  selectors: typeof selectors;
  errors: { TimeoutError: new (message?: string) => Error };
}
export interface BrowserContext extends Bindings, Routing, AsyncDisposable, EventSource<ContextEvents>, ListenerRemoval {
  readonly tracing: Tracing;
  readonly request: APIRequestContext;
  browser(): Browser;
  newCDPSession(target: Page | Frame): Promise<CDPSession>;
  /** @deprecated Chrome no longer has background pages, so this is always empty. */
  backgroundPages(): Page[];
  serviceWorkers(): Worker[];
  readonly debugger: Debugger;
  readonly credentials: Credentials;
  newPage(): Promise<Page>;
  pages(): Page[];
  isClosed(): boolean;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  setHTTPCredentials(credentials: HTTPCredentials | HTTPCredentials[] | null): Promise<void>;
  clearPermissions(): Promise<void>;
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  addCookies(cookies: readonly CookieParam[]): Promise<void>;
  setStorageState(state: string | Partial<StorageState>): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  setGeolocation(geolocation: Geolocation | null): Promise<void>;
  grantPermissions(permissions: readonly string[], options?: { origin?: string }): Promise<void>;
  addInitScript<Arg>(script: InitScript<Arg>, arg?: Arg): Promise<Disposable>;
  storageState(options?: { path?: string; indexedDB?: boolean; opfs?: boolean }): Promise<StorageState>;
  clearCookies(options?: { name?: Text; domain?: Text; path?: Text }): Promise<void>;
  close(options?: { reason?: string }): Promise<void>;
}
type AttachOptions = { body?: string | Buffer; path?: string; contentType?: string };
type StepOptions = { box?: boolean; timeout?: number };
export interface TestStepInfo {
  annotations: TestAnnotation[];
  titlePath: string[];
  attach(name: string, options?: AttachOptions): Promise<void>;
  skip(): void;
  skip(condition: unknown, description?: string): void;
}
export interface TestDetails {
  tag?: string | string[];
  annotation?: TestAnnotation | TestAnnotation[];
  lock?: string | string[];
}
interface TestDefinition<Fixtures> {
  (title: string, body: Body<Fixtures>): void;
  (title: string, details: TestDetails, body: Body<Fixtures>): void;
}
interface Describe {
  (body: () => void): void;
  (title: string, body: () => void): void;
  (title: string, details: TestDetails, body: () => void): void;
}
interface ScopedModifier<Fixtures> {
  (condition?: unknown, description?: string): void;
  (condition: Body<Fixtures>, description?: string): void;
}
interface Hook<Fixtures> {
  (body: Body<Fixtures>): void;
  (title: string, body: Body<Fixtures>): void;
}

type WorkerInfo = Pick<TestInfo, 'config' | 'project' | 'workerIndex' | 'parallelIndex'>;
type Setup<Value, Deps, Info = TestInfo> = (deps: Deps, use: (value: Value) => Promise<void>, info: Info) => unknown;
interface FixtureOptions { auto?: boolean; timeout?: number; title?: string; box?: boolean | 'self' }
type FixtureDefinitions<Test, Worker, TestDeps, WorkerDeps> = {
  [Key in keyof Test]: Test[Key] | Setup<Test[Key], TestDeps>
    | [Setup<Test[Key], TestDeps>, FixtureOptions & { scope?: 'test'; option?: boolean }]
    | [Test[Key], FixtureOptions & { scope?: 'test'; option: true }];
} & {
  [Key in keyof Worker]: Worker[Key] | Setup<Worker[Key], WorkerDeps, WorkerInfo>
    | [Setup<Worker[Key], WorkerDeps, WorkerInfo>, FixtureOptions & { scope: 'worker'; option?: boolean }]
    | [Worker[Key], FixtureOptions & { scope: 'worker'; option: true }];
};

type TestType<Test, Worker> = TestDefinition<Test & Worker> & {
  describe: Describe & {
    skip: Describe;
    only: Describe;
    fixme: Describe;
    serial: Describe & { only: Describe };
    parallel: Describe & { only: Describe };
    configure(options: {
      mode?: 'default' | 'parallel' | 'serial'; retries?: number; timeout?: number; lock?: string | string[];
    }): void;
  };
  skip: TestDefinition<Test & Worker> & ScopedModifier<Test & Worker>;
  fixme: TestDefinition<Test & Worker> & ScopedModifier<Test & Worker>;
  fail: TestDefinition<Test & Worker> & ScopedModifier<Test & Worker> & { only: TestDefinition<Test & Worker> };
  slow: ScopedModifier<Test & Worker>;
  abort(message?: string): never;
  info(): TestInfo;
  expect: typeof expect;
  only: TestDefinition<Test & Worker>;
  step: {
    <Result>(title: string, body: (step: TestStepInfo) => Result, options?: StepOptions): Promise<Awaited<Result>>;
    skip(title: string, body: (step: TestStepInfo) => unknown, options?: StepOptions): Promise<void>;
  };
  setTimeout(timeout: number): void;
  use(options: RunnerUseOptions & Partial<Omit<Test & Worker, 'page' | 'context' | 'browser' | 'request'>>): void;
  beforeEach: Hook<Test & Worker>;
  afterEach: Hook<Test & Worker>;
  beforeAll: Hook<Test & Worker>;
  afterAll: Hook<Test & Worker>;
  extend<ExtraTest = {}, ExtraWorker = {}>(
    fixtures: FixtureDefinitions<ExtraTest, ExtraWorker, Test & Worker & ExtraTest & ExtraWorker, Worker & ExtraWorker>
  ): TestType<Test & ExtraTest, Worker & ExtraWorker>;
};
export const test: TestType<{
  page: Page; context: BrowserContext; request: APIRequestContext; isMobile: boolean; javaScriptEnabled: boolean;
  baseURL: string | undefined;
  testIdAttribute: string;
},
  { browser: Browser; browserName: DeviceDescriptor['defaultBrowserType']; playwright: PlaywrightLibrary }>;
type MergedTestFixtures<List> = List extends [TestType<infer Test, any>, ...infer Rest] ? Test & MergedTestFixtures<Rest> : {};
type MergedWorkerFixtures<List> = List extends [TestType<any, infer Worker>, ...infer Rest] ? Worker & MergedWorkerFixtures<Rest> : {};
export function mergeTests<List extends TestType<any, any>[]>(...tests: List): TestType<MergedTestFixtures<List>, MergedWorkerFixtures<List>>;
export default test;
export interface DeviceDescriptor {
  userAgent: string;
  viewport: { width: number; height: number };
  screen?: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  defaultBrowserType: 'chromium' | 'firefox' | 'webkit';
}
export const devices: Record<string, DeviceDescriptor>;

type Patterns = string | RegExp | (string | RegExp)[];
export interface RunnerProject {
  name?: string;
  testDir?: string;
  testMatch?: Patterns;
  testIgnore?: Patterns;
  timeout?: number;
  retries?: number | RunnerRetries | RunnerRetries[];
  repeatEach?: number;
  grep?: Patterns;
  grepInvert?: Patterns;
  fullyParallel?: boolean;
  ignoreSnapshots?: boolean;
  metadata?: Record<string, unknown>;
  outputDir?: string;
  snapshotDir?: string;
  snapshotPathTemplate?: string;
  respectGitIgnore?: boolean;
  expect?: Timed & {
    toPass?: Timed & { intervals?: readonly number[] }; toMatchSnapshot?: SnapshotComparisonOptions;
    toHaveScreenshot?: ScreenshotAssertionOptions & { pathTemplate?: string };
    toMatchAriaSnapshot?: { pathTemplate?: string; children?: 'contain' | 'equal' | 'deep-equal' };
  };
  workers?: number | `${number}%`;
  webServer?: RunnerWebServer | RunnerWebServer[];
  /** Projects that must pass before this one starts. */
  dependencies?: string[];
  /** A project that runs after this one and everything that depends on it. */
  teardown?: string;
  /** False leaves the project out unless --project names it. */
  default?: boolean;
  use?: RunnerUseOptions & Partial<Omit<DeviceDescriptor, 'viewport'>>;
}
/** How often to retry a failed test, or only one whose error matches `condition`. */
export interface RunnerRetries { count: number; condition?: RegExp }
export type RunnerWebServer = {
  command: string; cwd?: string; env?: Record<string, string>; timeout?: number; reuseExistingServer?: boolean;
} & ({ url: string; port?: never } | { port: number; url?: never });
export interface RunnerConfig extends Omit<RunnerProject, 'dependencies' | 'teardown' | 'default'> {
  failOnFlakyTests?: boolean;
  updateSnapshots?: 'all' | 'changed' | 'missing' | 'none';
  forbidOnly?: boolean;
  globalSetup?: string | string[];
  globalTeardown?: string | string[];
  globalTimeout?: number;
  maxFailures?: number;
  preserveOutput?: 'always' | 'never' | 'failures-only';
  projects?: RunnerProject[];
  /** When a failed test runs again: right away, after the other tests, or after them and alone. */
  retryStrategy?: 'immediate' | 'deferred' | 'isolated';
  shard?: { current: number; total: number } | null;
  tag?: string | string[];
}
export function defineConfig(...configs: RunnerConfig[]): RunnerConfig;
export interface RunTestsOptions extends LaunchOptions {
  config?: string;
  project?: string | string[];
  workers?: RunnerConfig['workers'];
  grep?: Patterns;
  durations?: boolean;
  /** Whether all workers use one browser. By default up to four share one when it is `chrome-headless-shell`. */
  shareBrowser?: boolean;
  updateSnapshots?: RunnerConfig['updateSnapshots'];
  ignoreSnapshots?: boolean;
}
/** Runs specs once per process. Start a new process for another run. Rejects with the first error outside any test. */
export function runTests(paths?: string[], options?: RunTestsOptions): Promise<{
  passed: number;
  failed: number;
  skipped: number;
  status: 'passed' | 'failed' | 'timedout' | 'interrupted';
}>;
