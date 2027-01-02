import type { StdioOptions } from 'node:child_process';

export const NATIVE_PLATFORMS: readonly ['linux-x64', 'linux-arm64', 'darwin-arm64'];
export function getNativePlatform(platform?: string, arch?: string): string;
export function supportsNativeBundle(): boolean;

export interface NativeDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  packageDir?: string;
  repoDriverPath?: string;
  includeBundled?: boolean;
}

export function findNativeBinary(options?: NativeDiscoveryOptions): string | null;

export interface NativeSpawnOptions {
  binaryPath?: string;
  nodeCliPath?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
}

export function spawnNativeBinary(args: readonly string[], options?: NativeSpawnOptions): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}>;
