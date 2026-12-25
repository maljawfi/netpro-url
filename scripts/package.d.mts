export interface ZipResult {
  file: string;
  entries: string[];
  bytes: number;
}

export function crc32(buffer: Uint8Array): number;
export function createZipArchive(sourceDir: string, outFile: string, now?: Date): ZipResult;
export function listZipEntries(zipPath: string): string[];
export function packageZip(options?: { rootDir?: string; now?: Date }): ZipResult;
export function packageXpi(options?: { rootDir?: string; now?: Date }): ZipResult;
export function resolveBinary(candidate: string, env?: NodeJS.ProcessEnv): string | null;
export function findDefaultChromeBinary(env?: NodeJS.ProcessEnv): string | null;
export function packageCrx(options?: {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
}): { file: string; binary: string };

export interface RunCliOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  logError?: (message: string) => void;
  now?: Date;
  buildAll?: (
    rootDir: string,
    env: NodeJS.ProcessEnv,
    log: (message: string) => void
  ) => number;
}

export function buildAll(
  rootDir?: string,
  env?: NodeJS.ProcessEnv,
  log?: (message: string) => void
): number;

export function runCli(args: string[], options?: RunCliOptions): number;