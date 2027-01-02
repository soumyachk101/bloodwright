export interface LaunchOptions {
  executablePath?: string;
  chromiumSandbox?: boolean;
  headless?: boolean;
  native?: boolean;
}

export interface Browser {
  readonly backend: 'native' | 'direct';
  newContext(): Promise<BrowserContext>;
  close(): Promise<void>;
}

export interface BrowserContext {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

export interface ActionOptions {
  timeout?: number;
  strict?: boolean;
}

export interface ClickOptions extends ActionOptions {
  force?: boolean;
}

export interface Locator {
  click(options?: ClickOptions): Promise<void>;
  fill(value: string, options?: ActionOptions): Promise<void>;
  textContent(options?: ActionOptions): Promise<string | null>;
  ariaSnapshot(options?: ActionOptions): Promise<string>;
}

export interface Response {
  status(): number;
  statusText(): string;
  url(): string;
  ok(): boolean;
  headers(): Record<string, string>;
}

export interface Page {
  goto(url: string, options?: { timeout?: number; waitUntil?: 'load' }): Promise<Response | null>;
  click(selector: string, options?: ClickOptions): Promise<void>;
  fill(selector: string, value: string, options?: ActionOptions): Promise<void>;
  textContent(selector: string, options?: ActionOptions): Promise<string | null>;
  evaluate<T>(fn: () => T): Promise<Awaited<T>>;
  evaluate<Arg, T>(fn: (arg: Arg) => T, arg: Arg): Promise<Awaited<T>>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  title(): Promise<string>;
  url(): string;
  locator(selector: string): Locator;
  close(): Promise<void>;
}

export const chromium: {
  launch(options?: LaunchOptions): Promise<Browser>;
};
