import type { CDPClient, LaunchOptions } from './direct.js';

export interface ReapResult {
  zombiesReaped: number;
  profilesCleaned: number;
}

export function reapZombieProfiles(profileDir: string, options?: { signal?: AbortSignal }): Promise<ReapResult>;

export interface BrowserPoolOptions {
  minBrowsers?: number;
  maxBrowsers?: number;
  maxContextsPerBrowser?: number;
  maxContextUses?: number;
  browserIdleMs?: number;
  acquireTimeoutMs?: number;
  healthCheckIntervalMs?: number;
  reapIntervalMs?: number;
  profileDir?: string;
  launchOptions?: LaunchOptions;
  launcher?: (options: LaunchOptions, signal: AbortSignal) => Promise<CDPClient>;
  reaper?: (profileDir: string) => Promise<ReapResult>;
}

export interface PoolAcquireOptions {
  timeout?: number;
  signal?: AbortSignal;
  contextOptions?: Record<string, unknown>;
}

export interface BrowserLeaseIds {
  leaseId: string;
  browserId: string;
  browserContextId: string;
  targetId: string;
  sessionId: string;
}

export interface BrowserLease extends BrowserLeaseIds {
  client: CDPClient;
  release(): Promise<void>;
  destroy(): Promise<void>;
}

export interface PoolStatus {
  browsers: Array<{ browserId: string; pid?: number; activeLeases: number; contextUses: number }>;
  totalBrowsers: number;
  healthyBrowsers: number;
  activeLeases: number;
  queuedWaiters: number;
  stats: ReapResult & {
    acquired: number;
    released: number;
    crashesRecovered: number;
    launches: number;
    launchFailures: number;
  };
}

export class BrowserPool {
  constructor(options?: BrowserPoolOptions);
  prewarm(count?: number): Promise<void>;
  acquire(options?: PoolAcquireOptions): Promise<BrowserLease>;
  release(leaseId: string): Promise<boolean>;
  reapZombies(): Promise<ReapResult>;
  status(): PoolStatus;
  close(): Promise<void>;
}
