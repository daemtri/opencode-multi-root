import { promises as fs } from "node:fs"
import {
  directoryIdentityKeys,
  pathKey,
  readDirectoryList,
  serializeDirectories,
  type AdditionalDirectory,
  type JsonValue,
  type SessionMetadata,
} from "./directories.ts"

/** Key under which projects are stored in the server plugin storage. */
export const PROJECTS_STORAGE_KEY = "projects"
export const PROJECTS_STORAGE_VERSION = 1
/** Session metadata key recording the directory roots last applied by this plugin. */
export const APPLIED_METADATA_KEY = "opencode.multiRoot.applied"

export interface Project {
  readonly id: string
  readonly name: string
  readonly directories: AdditionalDirectory[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Trim and collapse whitespace in a project name. Returns undefined when empty or not a string. */
export function normalizeProjectName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.replace(/\s+/g, " ").trim()
  return normalized ? normalized : undefined
}

/** Case-insensitive comparison key for project names. */
export function projectNameKey(name: string): string {
  return normalizeProjectName(name)?.toLowerCase() ?? ""
}

/** Read and validate stored projects. Never throws on malformed data. */
export function normalizeStoredProjects(raw: unknown): Project[] {
  if (!isRecord(raw) || !Array.isArray(raw.projects)) return []
  const result: Project[] = []
  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  const seenDirectories = new Set<string>()
  for (const item of raw.projects) {
    if (!isRecord(item)) continue
    if (typeof item.id !== "string") continue
    const id = item.id.trim()
    if (!id || seenIds.has(id)) continue
    const name = normalizeProjectName(item.name)
    if (!name) continue
    const nameKey = projectNameKey(name)
    if (seenNames.has(nameKey)) continue

    const directories: AdditionalDirectory[] = []
    for (const directory of readDirectoryList(item.directories)) {
      const keys = directoryIdentityKeys(directory)
      if (keys.some((key) => seenDirectories.has(key))) continue
      for (const key of keys) seenDirectories.add(key)
      directories.push(directory)
    }

    seenIds.add(id)
    seenNames.add(nameKey)
    result.push({ id, name, directories })
  }
  return result
}

/** JSON-safe form persisted in plugin storage. */
export function serializeProjects(projects: readonly Project[]): JsonValue {
  return {
    version: PROJECTS_STORAGE_VERSION,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      directories: serializeDirectories(project.directories),
    })),
  }
}

/** Lexical and real path keys for a session's working directory. */
export async function sessionDirectoryKeys(directory: string): Promise<string[]> {
  const keys = [pathKey(directory)]
  try {
    const real = await fs.realpath(directory)
    const realKey = pathKey(real)
    if (!keys.includes(realKey)) keys.push(realKey)
  } catch {
    // The directory may no longer exist on disk; matching still works on the lexical path.
  }
  return keys
}

function isWithin(sessionKey: string, directoryKey: string): boolean {
  if (sessionKey === directoryKey) return true
  const prefix = directoryKey.endsWith("/") ? directoryKey : `${directoryKey}/`
  return sessionKey.startsWith(prefix)
}

/** Find the most specific project containing the session directory. Ties keep the earlier project. */
export function findCurrentProject(
  projects: readonly Project[],
  sessionKeys: readonly string[],
): { project: Project; matchedLength: number } | undefined {
  let best: { project: Project; matchedLength: number } | undefined
  for (const project of projects) {
    for (const directory of project.directories) {
      for (const directoryKey of directoryIdentityKeys(directory)) {
        if (!sessionKeys.some((sessionKey) => isWithin(sessionKey, directoryKey))) continue
        if (!best || directoryKey.length > best.matchedLength) {
          best = { project, matchedLength: directoryKey.length }
        }
      }
    }
  }
  return best
}

/** Resolve the project a session belongs to and the directories that should be added to it. */
export async function resolveSessionProject(
  projects: readonly Project[],
  sessionDirectory: string,
): Promise<{ project: Project; directories: AdditionalDirectory[] } | undefined> {
  const sessionKeys = await sessionDirectoryKeys(sessionDirectory)
  const match = findCurrentProject(projects, sessionKeys)
  if (!match) return undefined
  const directories = match.project.directories.filter((directory) => {
    const keys = directoryIdentityKeys(directory)
    return !keys.some((key) => sessionKeys.includes(key))
  })
  return { project: match.project, directories }
}

/** Read the directory roots this plugin last applied to a session. */
export function readAppliedDirectories(metadata: unknown): AdditionalDirectory[] {
  if (!isRecord(metadata)) return []
  return readDirectoryList(metadata[APPLIED_METADATA_KEY])
}

/** Whether two directory lists grant access to the same set of paths, ignoring order and notes. */
export function sameDirectoryTargets(a: readonly AdditionalDirectory[], b: readonly AdditionalDirectory[]): boolean {
  const keysOf = (list: readonly AdditionalDirectory[]): string[] => {
    const keys = new Set<string>()
    for (const directory of list) {
      for (const key of directoryIdentityKeys(directory)) keys.add(key)
    }
    return [...keys].sort()
  }
  const left = keysOf(a)
  const right = keysOf(b)
  return left.length === right.length && left.every((key, index) => key === right[index])
}

function copyMetadata(metadata: unknown): Record<string, JsonValue> {
  return isRecord(metadata) ? ({ ...metadata } as Record<string, JsonValue>) : {}
}

/** Copy session metadata with the applied-directories record replaced (or removed when empty). */
export function withAppliedDirectories(metadata: unknown, directories: readonly AdditionalDirectory[]): SessionMetadata {
  const next = copyMetadata(metadata)
  if (directories.length > 0) next[APPLIED_METADATA_KEY] = serializeDirectories(directories)
  else delete next[APPLIED_METADATA_KEY]
  return next
}

/** Copy session metadata without the applied-directories record. */
export function withoutAppliedDirectories(metadata: unknown): SessionMetadata {
  const next = copyMetadata(metadata)
  delete next[APPLIED_METADATA_KEY]
  return next
}

/** System prompt block injected into every request for a session that belongs to a project. */
export function formatProjectDirectories(
  directories: readonly AdditionalDirectory[],
  primaryDirectory: string,
  projectName: string,
): string {
  const lines = [
    "<additional_directories>",
    `This session belongs to the project "${projectName}". Its working directory is ${primaryDirectory}. The project adds these directory roots to this session:`,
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
