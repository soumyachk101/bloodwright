import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('.', import.meta.url));
export const NATIVE_PLATFORMS = Object.freeze(['linux-x64', 'linux-arm64', 'darwin-arm64']);

export function getNativePlatform(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function supportsNativeBundle() {
  if (process.platform === 'linux') {
    const version = process.report.getReport().header.glibcVersionRuntime;
    const [major, minor] = version?.split('.').map(Number) ?? [];
    return major > 2 || (major === 2 && minor >= 34);
  }
  if (process.platform === 'darwin') return Number.parseInt(release(), 10) >= 24;
  return true;
}

function existingFile(path) {
  if (!path) return null;
  try {
    const absolute = resolve(path);
    return statSync(absolute, { throwIfNoEntry: false })?.isFile() ? absolute : null;
  } catch {
    return null;
  }
}

export function findNativeBinary({
  env = process.env, platform = process.platform, arch = process.arch, packageDir = packageRoot,
  repoDriverPath, includeBundled = true,
} = {}) {
  const binaryName = platform === 'win32' ? 'bloodwright.exe' : 'bloodwright';
  return existingFile(env.BLOODWRIGHT_NATIVE_BIN)
    ?? (includeBundled ? existingFile(resolve(packageDir, 'native', getNativePlatform(platform, arch), binaryName)) : null)
    ?? (platform === process.platform && arch === process.arch
      ? existingFile(repoDriverPath ?? resolve(packageDir, '../../driver/build', binaryName)) : null);
}

export async function spawnNativeBinary(args, {
  binaryPath = findNativeBinary(), nodeCliPath = resolve(packageRoot, 'cli.js'), env = process.env, stdio = 'inherit',
} = {}) {
  if (!binaryPath) throw new Error('Native Bloodwright binary not found');
  const child = spawn(binaryPath, args, { env: { ...env, BLOODWRIGHT_NODE_CLI: nodeCliPath }, stdio });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    return { code, signal };
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
