import type { A11yReport, ConsoleReport, Cookie, LcpReport, MemoryReport, NetworkReport } from './devtools.js';
import type { LaunchOptions } from './direct.js';
import type { SnapshotBudget } from './snapshot.js';

export interface SessionOptions {
  session?: string;
  signal?: AbortSignal;
}

interface TimedOptions extends SessionOptions {
  timeout?: number;
}

interface TargetOptions extends TimedOptions {
  target: string;
}

export interface SnapshotOptions extends SnapshotBudget {
  selector?: string;
  viewportOnly?: boolean;
}

export interface FusedSnapshotOptions extends SnapshotOptions {
  snapshot?: 'full' | 'diff';
}

export interface OpenOptions extends SessionOptions, FusedSnapshotOptions,
  Pick<LaunchOptions, 'engine' | 'executablePath' | 'cdpUrl' | 'headless' | 'lowMemory' | 'timeout' | 'profile'> {
  url: string;
  /** Record console messages, issues, and network traffic from before the first navigation. */
  capture?: boolean;
  blockMedia?: boolean;
  maxTabs?: number;
}

export interface PageInfo {
  url: string;
  title: string;
  tabIndex: number;
}

export interface SessionSnapshot {
  session: string;
  url: string;
  title: string;
  text: string;
  isDiff: boolean;
  changed: boolean;
  refsCount: number;
  truncated: boolean;
  totalNodes: number;
}

type SessionPage = PageInfo & { session: string };
export type ActionStatus = 'succeeded' | 'failed' | 'uncertain';
export interface ActionEvidence {
  action: string;
  target?: string;
  dispatched: boolean;
  url?: string;
  urlBefore?: string;
  navigated?: boolean;
  reason?: string;
}
export interface ActionOutcome {
  status: ActionStatus;
  retrySafe: boolean;
  evidence: ActionEvidence;
}
export class ActionError extends Error {
  constructor(message: string, outcome: ActionOutcome, options?: ErrorOptions);
  outcome: ActionOutcome;
}
type ActionResult = { outcome: ActionOutcome };
type Observation = { snapshot: SessionSnapshot; snapshotError?: undefined }
  | { snapshot?: undefined; snapshotError: string };
type PressOptions = TimedOptions & { target?: string; key: string };
type FillOptions = TargetOptions & { value: string };
type ClickOptions = TargetOptions & { force?: boolean };
type TypeOptions = TargetOptions & { text: string };
type WaitOptions = TimedOptions & { target: number | string };
type SelectResult = { values: string[] };

interface Mutation<Options, Plain = object, Fused = Observation> {
  (options: Options & FusedSnapshotOptions & Required<Pick<FusedSnapshotOptions, 'snapshot'>>): Promise<ActionResult & Fused>;
  (options: Options & FusedSnapshotOptions & { snapshot?: undefined }): Promise<ActionResult & Plain>;
  (options: Options & FusedSnapshotOptions): Promise<ActionResult & (Plain | Fused)>;
}

type Navigation = Mutation<TimedOptions, SessionPage, SessionPage & Observation>
  & ((options?: undefined) => Promise<ActionResult & SessionPage>);

type Step<Action, Options> = { action: Action } & Omit<Options, keyof SessionOptions>;
export type BatchStep =
  | Step<'open', OpenOptions>
  | Step<'click', ClickOptions & FusedSnapshotOptions>
  | Step<'hover', TargetOptions & FusedSnapshotOptions>
  | Step<'fill' | 'select', FillOptions & FusedSnapshotOptions>
  | Step<'type', TypeOptions & FusedSnapshotOptions>
  | Step<'press', PressOptions & FusedSnapshotOptions>
  | Step<'back' | 'forward' | 'reload', TimedOptions & FusedSnapshotOptions>
  | Step<'wait', WaitOptions>;

export interface BatchOptions extends FusedSnapshotOptions {
  recovery?: false;
  checkpoint?: never;
  resume?: never;
  steps: readonly BatchStep[];
  stopOnError?: boolean;
  timeout?: number;
}

export interface BatchError {
  stepIndex: number;
  action: string;
  error: string;
  outcome: ActionOutcome;
}

interface BatchSuccess extends ActionResult {
  stepsCompleted: number;
  results: (ActionResult & (Partial<SessionPage> & Partial<Observation> & Partial<SelectResult> | BatchError))[];
  snapshot?: SessionSnapshot;
  snapshotError?: string;
}

export type BatchResult = BatchSuccess & (BatchError | { error?: never });

/** Only return false for a known incomplete, side-effect-free local read. Never issue browser commands here. */
export interface BatchReadiness {
  read(identity: Readonly<{ workflowId: string; stepIndex: number }>): boolean;
  /** Includes the first read. Both limits must be positive safe integers. */
  maxAttempts: number;
  timeoutMs: number;
}

export interface RecoveryBatchOptions extends Omit<BatchOptions, 'steps' | 'recovery'> {
  recovery: true;
  checkpoint?: never;
  resume?: never;
  steps: readonly (BatchStep & { readiness?: BatchReadiness })[];
}

export type BatchOutcome = { stepIndex: number } & (
  | { outcome: 'completed' }
  | { outcome: 'pre-dispatch'; reason: 'invalid-step' | 'attempt-limit' | 'deadline' | 'session-closed' | 'unavailable' }
  | { outcome: 'unknown'; reason: 'reconciliation-required' }
);

/** Results contain completed steps in order. Completion acknowledges the action, not an external commit. */
export interface RecoveryBatchResult extends BatchSuccess {
  outcomes: BatchOutcome[];
  results: (ActionResult & Partial<SessionPage> & Partial<Observation> & Partial<SelectResult>)[];
}

declare const checkpointHandle: unique symbol;
export type BatchCheckpointHandle = { readonly [checkpointHandle]: true };

export interface BatchCheckpointOptions {
  /** Synchronous, read-only browser expression returning true for the supplied stepIndex. */
  readonly verify: string;
  /** Maximum retained age from the first pause. Defaults to 300000 ms. */
  readonly ttlMs?: number;
  /** Total elapsed time from the initial request, including queue time. Defaults to 60000 ms. */
  readonly budgetMs?: number;
  /** Total calls that can advance this checkpoint, including the initial call. Defaults to 8. */
  readonly maxAttempts?: number;
}

type CheckpointStep<S = BatchStep> = S extends { action: 'click' | 'hover' | 'fill' | 'select' | 'type' | 'press' | 'wait' }
  ? Omit<S, keyof FusedSnapshotOptions> & { readiness?: BatchReadiness } : never;

/** Freeze the plan array, every step, each readiness object and checkpoint options before invoking. */
export interface CheckpointBatchOptions {
  recovery: true;
  steps: readonly CheckpointStep[];
  checkpoint: Readonly<BatchCheckpointOptions>;
  resume?: BatchCheckpointHandle;
  timeout?: number;
  stopOnError?: boolean;
}

export interface CheckpointBatchResult {
  stepsCompleted: number;
  results: Extract<BatchOutcome, { outcome: 'completed' }>[];
  outcomes: (BatchOutcome | { stepIndex: number; outcome: 'pre-dispatch'; reason: 'readiness-incomplete' | 'checkpoint-invalidated' })[];
  outcome: ActionResult['outcome'];
  checkpoint?: { status: 'paused'; version: 1; workflowId: string; handle: BatchCheckpointHandle };
}

export interface RunTraceSummary {
  totalEvents: number;
  actions: number;
  succeeded: number;
  failed: number;
  uncertain: number;
}

export class SessionManager {
  constructor(options?: { profileDir?: string; maxTabs?: number; idleTimeoutMs?: number; checkpointMaxEntries?: number; driver?: 'direct' | 'playwright' });
  /** Launch a browser ahead of the first `open` with matching launch options. */
  warm(options?: Pick<LaunchOptions, 'engine' | 'executablePath' | 'cdpUrl' | 'headless' | 'lowMemory' | 'timeout'>): void;
  open: Mutation<OpenOptions, SessionPage, SessionPage & Observation>;
  snapshot(options?: SessionOptions & SnapshotOptions & { diff?: boolean }): Promise<SessionSnapshot>;
  click: Mutation<ClickOptions>;
  fill: Mutation<FillOptions>;
  type: Mutation<TypeOptions>;
  press: Mutation<PressOptions>;
  hover: Mutation<TargetOptions>;
  select: Mutation<FillOptions, SelectResult, SelectResult & Observation>;
  batch(session: string | undefined, options: CheckpointBatchOptions, signal?: AbortSignal): Promise<CheckpointBatchResult>;
  batch(session: string | undefined, options: RecoveryBatchOptions, signal?: AbortSignal): Promise<RecoveryBatchResult>;
  batch(session: string | undefined, options: BatchOptions, signal?: AbortSignal): Promise<BatchResult>;
  text(options?: TimedOptions & { target?: string }): Promise<{ text: string }>;
  eval(options: SessionOptions & { expression: string }): Promise<{ value: unknown }>;
  screenshot(options?: TimedOptions & { path?: string; fullPage?: boolean }): Promise<{ path: string } | { base64: string }>;
  resize(options: SessionOptions & { width: number; height: number }): Promise<SessionPage>;
  emulateMedia(options: SessionOptions & { colorScheme: 'light' | 'dark' }): Promise<SessionPage>;
  back: Navigation;
  forward: Navigation;
  reload: Navigation;
  tabs(options?: SessionOptions): Promise<{ session: string; tabs: (PageInfo & { active: boolean })[] }>;
  newTab(options?: TimedOptions & { url?: string }): Promise<SessionPage>;
  switchTab(options: SessionOptions & { index: number }): Promise<SessionPage>;
  closeTab(options?: SessionOptions & { index?: number }): Promise<{ session: string; tabIndex: number }>;
  wait: Mutation<WaitOptions>;
  console(options?: SessionOptions & { clear?: boolean }): Promise<ConsoleReport & { session: string }>;
  network(options?: SessionOptions & { clear?: boolean }): Promise<NetworkReport & { session: string }>;
  cookies(options?: SessionOptions & { all?: boolean; clear?: boolean }): Promise<{ session: string; cookies: Cookie[] }>;
  perf(options?: SessionOptions): Promise<LcpReport & { session: string }>;
  a11y(options?: SessionOptions): Promise<A11yReport & { session: string }>;
  memory(options?: SessionOptions): Promise<MemoryReport & { session: string }>;
  heapSnapshot(options: SessionOptions & { path: string }): Promise<{ path: string }>;
  traceStart(options?: SessionOptions): Promise<void>;
  traceStop(options: SessionOptions & { path: string }): Promise<{ path: string }>;
  runTraceStart(options: SessionOptions & { path: string; redact?: boolean; includeInputValues?: boolean }):
    Promise<{ session: string; path: string }>;
  runTraceStop(options?: SessionOptions):
    Promise<{ session: string; path: string; events: number; summary: RunTraceSummary }>;
  listSessions(): string[];
  status(options?: SessionOptions): Promise<{
    session: string; open: boolean; tabs: number; url: string | null; title: string | null; tabIndex: number | null;
  }>;
  close(options?: SessionOptions): Promise<{ session: string; closed: boolean }>;
  closeAll(): Promise<void>;
}
