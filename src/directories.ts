import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

/** Key under which additional directory roots are stored in Session metadata. */
export const METADATA_KEY = "opencode.multiRoot.directories"

export type JsonValue = string | number | boolean | null | JsonValue[] | { readonly [key: string]: JsonValue }
export type SessionMetadata = { readonly [key: string]: JsonValue }

export interface AdditionalDirectory {
  /** Absolute path as the user referred to it. */
  readonly path: string
  /** Canonical path (symlinks resolved) when it differs from `path`. */
  readonly realPath?: string
  readonly description?: string
}

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stripWindowsLongPathPrefix(value: string): string {
  if (process.platform !== "win32") return value
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`
  if (value.startsWith("\\\\?\\")) return value.slice(4)
  return value
}

/** Stable comparison key for a path. Windows paths compare case-insensitively. */
export function pathKey(value: string): string {
  const normalized = stripWindowsLongPathPrefix(value).replaceAll("\\", "/")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2))
  return value
}

/**
 * Resolve a user-supplied path against the session's primary working directory.
 * Does not touch the filesystem, so it also works after a directory has been deleted.
 */
export function resolveInputPath(raw: string, base: string): string {
  const input = raw.trim()
  if (!input) throw new Error("Directory path must not be empty.")
  if (input.includes("\0")) throw new Error("Directory path must not contain null bytes.")
  const resolved = stripWindowsLongPathPrefix(path.resolve(base, expandHome(input)))
  if (resolved.includes("*") || resolved.includes("?")) {
    throw new Error(`Directory path cannot contain wildcard characters (* or ?): ${resolved}`)
  }
  return resolved
}

export interface LocatedDirectory {
  /** Lexical absolute path. */
  readonly path: string
  /** Canonical path, which may equal `path`. */
  readonly realPath: string
}

/** Resolve a directory path, verify that it exists and is a directory, and return both spellings. */
export async function locateDirectory(raw: string, base: string): Promise<LocatedDirectory> {
  const lexical = resolveInputPath(raw, base)
  let info
  try {
    info = await fs.stat(lexical)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`Directory not found: ${lexical}`)
    throw new Error(`Unable to access directory ${lexical}: ${(error as Error).message}`)
  }
  if (!info.isDirectory()) throw new Error(`Not a directory: ${lexical}`)
  try {
    const realPath = stripWindowsLongPathPrefix(await fs.realpath(lexical))
    return { path: lexical, realPath }
  } catch (error) {
    throw new Error(`Unable to resolve directory ${lexical}: ${(error as Error).message}`)
  }
}

function normalizeDescription(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const description = value.replace(/\s+/g, " ").trim()
  return description ? description : undefined
}

export function normalizeDescriptionInput(value: string | undefined): string | undefined {
  return normalizeDescription(value)
}

function normalizeStoredPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const stored = stripWindowsLongPathPrefix(value.trim())
  if (!stored || !pathIsAbsolute(stored) || stored.includes("*") || stored.includes("?")) return undefined
  return stored
}

function pathIsAbsolute(value: string): boolean {
  // Accept both slash styles for Windows paths even when metadata is read on another host.
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

/** Build a normalized `AdditionalDirectory`, omitting `realPath` when it adds nothing. */
export function makeDirectoryEntry(
  directory: string,
  realPath?: string,
  description?: string,
): AdditionalDirectory {
  const normalizedDescription = normalizeDescription(description)
  const normalizedRealPath = realPath && pathKey(realPath) !== pathKey(directory) ? realPath : undefined
  return {
    path: directory,
    ...(normalizedRealPath ? { realPath: normalizedRealPath } : {}),
    ...(normalizedDescription ? { description: normalizedDescription } : {}),
  }
}

/** Read, validate and deduplicate a list of directory entries. Never throws on malformed data. */
export function readDirectoryList(raw: unknown): AdditionalDirectory[] {
  if (!Array.isArray(raw)) return []
  const result: AdditionalDirectory[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    let entry: AdditionalDirectory | undefined
    if (typeof item === "string") {
      const stored = normalizeStoredPath(item)
      if (stored) entry = makeDirectoryEntry(stored)
    } else if (isRecord(item)) {
      const stored = normalizeStoredPath(item.path)
      if (stored) {
        entry = makeDirectoryEntry(stored, normalizeStoredPath(item.realPath), normalizeDescription(item.description))
      }
    }
    if (!entry) continue
    const keys = directoryIdentityKeys(entry)
    if (keys.some((key) => seen.has(key))) continue
    for (const key of keys) seen.add(key)
    result.push(entry)
  }
  return result
}

/** Read and validate additional directories from session metadata. Never throws on malformed data. */
export function readAdditionalDirectories(metadata: unknown): AdditionalDirectory[] {
  if (!isRecord(metadata)) return []
  return readDirectoryList(metadata[METADATA_KEY])
}

/** All known spellings of a directory, as comparison keys. */
export function directoryIdentityKeys(directory: Pick<AdditionalDirectory, "path" | "realPath">): string[] {
  const keys = [pathKey(directory.path)]
  if (directory.realPath && pathKey(directory.realPath) !== keys[0]) keys.push(pathKey(directory.realPath))
  return keys
}

/** JSON-safe form persisted in session metadata. */
export function serializeDirectories(directories: readonly AdditionalDirectory[]): JsonValue[] {
  return directories.map((directory) => {
    const value: { [key: string]: JsonValue } = { path: directory.path }
    if (directory.realPath) value.realPath = directory.realPath
    if (directory.description) value.description = directory.description
    return value
  })
}

/** Permission rules that grant access to one additional directory root under every known spelling. */
export function directoryRules(directory: Pick<AdditionalDirectory, "path" | "realPath">): PermissionRule[] {
  const spellings = [directory.path]
  if (directory.realPath && pathKey(directory.realPath) !== pathKey(directory.path)) spellings.push(directory.realPath)
  return spellings.map((spelling) => ({
    action: "external_directory",
    resource: path.join(spelling, "*"),
    effect: "allow",
  }))
}

function ruleKey(rule: PermissionRule): string {
  return JSON.stringify([rule.action, rule.resource, rule.effect])
}

export function permissionRulesForDirectories(directories: readonly AdditionalDirectory[]): PermissionRule[] {
  const result: PermissionRule[] = []
  const seen = new Set<string>()
  for (const directory of directories) {
    for (const rule of directoryRules(directory)) {
      const key = ruleKey(rule)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(rule)
    }
  }
  return result
}

/**
 * Rebuild the session permission list after replacing `previous` directories with `next`.
 * Rules owned by this plugin are kept at the front so existing session rules still take precedence
 * (permission rules are last-match-wins). All unrelated rules are preserved.
 */
export function reconcilePermissions(
  current: readonly PermissionRule[] | undefined,
  previous: readonly AdditionalDirectory[],
  next: readonly AdditionalDirectory[],
): PermissionRule[] {
  const owned = new Set<string>()
  for (const directory of [...previous, ...next]) {
    for (const rule of directoryRules(directory)) owned.add(ruleKey(rule))
  }
  const preserved = (current ?? []).filter((rule) => !owned.has(ruleKey(rule)))
  return [...permissionRulesForDirectories(next), ...preserved]
}

/**
 * Ensure every directory has its external_directory allow rule. Returns the new ruleset only when a
 * rule is missing, otherwise undefined. Missing rules are prepended so existing session rules keep precedence.
 */
export function ensurePermissions(
  current: readonly PermissionRule[] | undefined,
  directories: readonly AdditionalDirectory[],
): PermissionRule[] | undefined {
  const existing = new Set((current ?? []).map(ruleKey))
  const missing = permissionRulesForDirectories(directories).filter((rule) => !existing.has(ruleKey(rule)))
  if (missing.length === 0) return undefined
  return [...missing, ...(current ?? [])]
}

/** System prompt block injected into every request for a session with additional directories. */
export function formatAdditionalDirectories(
  directories: readonly AdditionalDirectory[],
  primaryDirectory: string,
): string {
  const lines = [
    "<additional_directories>",
    `The user added the following additional directory roots to this session. The primary working directory is ${primaryDirectory}.`,
    "",
    ...directories.map((directory) => {
      const description = directory.description ? ` - ${directory.description}` : ""
      return `- ${directory.path}${description}`
    }),
    "",
    "These roots are authorized in this session for reading, searching, and modifying files in addition to the primary working directory:",
    "- Use read, edit, write, and patch with absolute paths under these roots. Never resolve these roots relative to the primary working directory.",
    "- Use glob and grep with `path` set to the absolute root (or a path inside it).",
    '- For shell commands inside one of these roots, pass the absolute root as `workdir`, or use `cd "<root>" && ...`. The default shell working directory remains the primary working directory.',
    "- Treat these roots as part of the user's current request scope. Search and inspect them directly when relevant instead of asking the user for their location.",
    "</additional_directories>",
  ]
  return lines.join("\n")
}
