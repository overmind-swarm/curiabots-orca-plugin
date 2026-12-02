// Minimal declarations for the few Node APIs the worker uses, so `tsc -p .` needs no @types/node
// (this repo has no npm dependencies at all). Orca's own types cover everything else.
declare namespace NodeJS {
  type Platform = 'aix' | 'darwin' | 'freebsd' | 'linux' | 'openbsd' | 'sunos' | 'win32' | (string & {})
  type ProcessEnv = Record<string, string | undefined>
}
declare const process: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; kill(pid: number, signal?: string): void }
interface Buffer extends Uint8Array {
  readonly length: number
  subarray(start?: number, end?: number): Buffer
  indexOf(value: number, byteOffset?: number): number
  lastIndexOf(value: number, byteOffset?: number): number
  toString(encoding?: string): string
}
declare const Buffer: {
  byteLength(text: string, encoding?: string): number
  from(text: string, encoding?: string): Buffer
  alloc(size: number): Buffer
}
declare module 'node:child_process' {
  export function spawn(
    file: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; windowsHide?: boolean; shell?: boolean; detached?: boolean; stdio?: string[] }
  ): {
    pid?: number
    stdout: { on(event: 'data', cb: (chunk: unknown) => void): void } | null
    stderr: { on(event: 'data', cb: (chunk: unknown) => void): void } | null
    kill(signal?: string): boolean
    on(event: 'error', cb: (error: Error & { code?: unknown }) => void): void
    on(event: 'close', cb: (code: number | null, signal: string | null) => void): void
  }
  export function execFile(
    file: string,
    args: string[],
    options: {
      timeout?: number
      killSignal?: string
      env?: NodeJS.ProcessEnv
      maxBuffer?: number
      windowsHide?: boolean
      shell?: boolean
      detached?: boolean
    },
    callback: (error: (Error & { code?: unknown; killed?: boolean; signal?: string }) | null, stdout: string, stderr: string) => void
  ): { pid?: number; kill(signal?: string): boolean }
}
declare module 'node:os' {
  export function homedir(): string
  export function hostname(): string
}
declare module 'node:path' {
  export function isAbsolute(path: string): boolean
  export function basename(path: string): string
  export function dirname(path: string): string
  export function normalize(path: string): string
  export function resolve(...parts: string[]): string
  export function join(...parts: string[]): string
  export const sep: string
}
declare module 'node:crypto' {
  export function createHash(algorithm: string): { update(data: string): { digest(encoding: string): string } }
  export function randomUUID(): string
  export function randomBytes(size: number): { toString(encoding: string): string }
}
declare module 'node:fs/promises' {
  interface Stats {
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
    size: number
    dev: number
    ino: number
    mtimeMs: number
  }
  interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  interface FileHandle {
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    stat(): Promise<Stats>
    close(): Promise<void>
  }
  export function open(path: string, flags: string): Promise<FileHandle>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function lstat(path: string): Promise<Stats>
  export function stat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function rename(from: string, to: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean })
    prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown }
    exec(sql: string): void
    close(): void
  }
}
