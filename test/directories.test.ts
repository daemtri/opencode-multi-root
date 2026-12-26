import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  METADATA_KEY,
  directoryIdentityKeys,
  directoryRules,
  ensurePermissions,
  formatAdditionalDirectories,
  locateDirectory,
  makeDirectoryEntry,
  permissionRulesForDirectories,
  readAdditionalDirectories,
  reconcilePermissions,
  resolveInputPath,
  serializeDirectories,
  type PermissionRule,
} from "../src/directories.ts"

let root: string
let primary: string
let repo: string
let alias: string | undefined
let a: { path: string; realPath: string }
let b: { path: string }

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "multi-root-dirs-")))
  primary = path.join(root, "primary")
  repo = path.join(root, "repo")
  a = { path: path.join(root, "a"), realPath: path.join(root, "real-a") }
  b = { path: path.join(root, "b") }
  await fs.mkdir(primary)
  await fs.mkdir(repo)
  await fs.writeFile(path.join(primary, "file.txt"), "not a directory")
  const link = path.join(root, "alias")
  try {
    await fs.symlink(repo, link, process.platform === "win32" ? "junction" : "dir")
    alias = link
  } catch {
    alias = undefined
  }
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe("resolveInputPath", () => {
  test("resolves relative paths against the primary directory", () => {
    expect(resolveInputPath("../repo", primary)).toBe(path.resolve(primary, "../repo"))
    expect(resolveInputPath("nested", primary)).toBe(path.resolve(primary, "nested"))
  })

  test("keeps absolute paths", () => {
    expect(resolveInputPath(repo, primary)).toBe(repo)
  })

  test("expands a leading tilde", () => {
    expect(resolveInputPath("~", primary)).toBe(path.resolve(os.homedir()))
    expect(resolveInputPath("~/project", primary)).toBe(path.join(os.homedir(), "project"))
  })

  test("rejects empty paths, null bytes and wildcards", () => {
    expect(() => resolveInputPath("   ", primary)).toThrow("must not be empty")
    expect(() => resolveInputPath("bad\0path", primary)).toThrow("null bytes")
    expect(() => resolveInputPath("../repo*", primary)).toThrow("wildcard")
    expect(() => resolveInputPath("../rep?", primary)).toThrow("wildcard")
  })

  test("rejects wildcard characters hidden behind relative traversal", () => {
    expect(() => resolveInputPath("./*/src", primary)).toThrow("wildcard")
  })
})

describe("locateDirectory", () => {
  test("returns lexical and canonical paths for an existing directory", async () => {
    const located = await locateDirectory("../repo", primary)
    expect(located.path).toBe(path.resolve(primary, "../repo"))
    expect(located.realPath).toBe(repo)
  })

  test("rejects missing paths and files", async () => {
    await expect(locateDirectory("../missing", primary)).rejects.toThrow("Directory not found")
    await expect(locateDirectory("file.txt", primary)).rejects.toThrow("Not a directory")
  })

  test("resolves symlinked directories to their target", async () => {
    if (!alias) return
    const located = await locateDirectory(alias, primary)
    expect(located.path).toBe(alias)
    expect(located.realPath).toBe(repo)
  })
})

describe("metadata helpers", () => {
  test("readAdditionalDirectories tolerates malformed metadata", () => {
    expect(readAdditionalDirectories(undefined)).toEqual([])
    expect(readAdditionalDirectories(null)).toEqual([])
    expect(readAdditionalDirectories("oops")).toEqual([])
    expect(readAdditionalDirectories({ [METADATA_KEY]: "oops" })).toEqual([])
    expect(readAdditionalDirectories({ [METADATA_KEY]: [null, 42, {}, { path: "" }] })).toEqual([])
  })

  test("reads legacy string entries and full entries", () => {
    const input = {
      other: true,
      [METADATA_KEY]: [
        repo,
        { path: primary, description: "  Main   repository  " },
        { path: path.join(root, "with-real"), realPath: path.join(root, "target") },
      ],
    }
    expect(readAdditionalDirectories(input)).toEqual([
      { path: repo },
      { path: primary, description: "Main repository" },
      { path: path.join(root, "with-real"), realPath: path.join(root, "target") },
    ])
  })

  test("skips relative paths, wildcard paths and duplicates", () => {
    const input = {
      [METADATA_KEY]: ["relative/repo", path.join(root, "*"), repo, { path: repo, description: "duplicate" }],
    }
    expect(readAdditionalDirectories(input)).toEqual([{ path: repo }])
  })

  test("deduplicates entries that point at the same canonical path", () => {
    const input = {
      [METADATA_KEY]: [{ path: repo }, { path: path.join(root, "alias-spelling"), realPath: repo }],
    }
    expect(readAdditionalDirectories(input)).toEqual([{ path: repo }])
  })

  test("makeDirectoryEntry omits empty descriptions and redundant real paths", () => {
    expect(makeDirectoryEntry(repo, repo, "   ")).toEqual({ path: repo })
    expect(makeDirectoryEntry(repo, path.join(root, "target"), "repo")).toEqual({
      path: repo,
      realPath: path.join(root, "target"),
      description: "repo",
    })
  })

  test("serializeDirectories produces JSON-safe entries", () => {
    const entries = [
      { path: repo, description: "frontend" },
      { path: primary, realPath: path.join(root, "real-primary"), description: "backend" },
    ]
    expect(JSON.parse(JSON.stringify(serializeDirectories(entries)))).toEqual(entries)
  })

  test("directoryIdentityKeys includes both spellings only when different", () => {
    expect(directoryIdentityKeys({ path: repo, realPath: repo })).toHaveLength(1)
    expect(directoryIdentityKeys({ path: repo, realPath: path.join(root, "target") })).toHaveLength(2)
  })
})

describe("permission rules", () => {
  const userDeny: PermissionRule = { action: "external_directory", resource: "D:/secret/*", effect: "deny" }
  const bashRule: PermissionRule = { action: "bash", resource: "*", effect: "deny" }

  test("covers every spelling of a root", () => {
    expect(directoryRules(a)).toEqual([
      { action: "external_directory", resource: path.join(a.path, "*"), effect: "allow" },
      { action: "external_directory", resource: path.join(a.realPath, "*"), effect: "allow" },
    ])
  })

  test("deduplicates identical rules across directories", () => {
    const rules = permissionRulesForDirectories([a, { path: a.path }])
    expect(rules).toHaveLength(2)
  })

  test("reconcilePermissions prepends owned rules and keeps unrelated rules in order", () => {
    const next = reconcilePermissions([userDeny, bashRule], [], [a])
    expect(next).toEqual([...directoryRules(a), userDeny, bashRule])

    const replaced = reconcilePermissions(next, [a], [b])
    expect(replaced).toEqual([...directoryRules(b), userDeny, bashRule])
  })

  test("reconcilePermissions removes all rules for removed directories", () => {
    const current = [...directoryRules(a), userDeny, ...directoryRules(b), bashRule]
    expect(reconcilePermissions(current, [a, b], [])).toEqual([userDeny, bashRule])
  })

  test("ensurePermissions reports nothing to do when all rules exist", () => {
    const current = [...directoryRules(a), bashRule]
    expect(ensurePermissions(current, [a])).toBeUndefined()
    expect(ensurePermissions(undefined, [])).toBeUndefined()
  })

  test("ensurePermissions prepends missing rules without touching existing order", () => {
    const current = [bashRule, ...directoryRules(b)]
    expect(ensurePermissions(current, [a, b])).toEqual([...directoryRules(a), bashRule, ...directoryRules(b)])
  })

  test("session rules placed after the grant still override it", () => {
    const rules = reconcilePermissions([userDeny], [], [a])
    expect(rules).toEqual([...directoryRules(a), userDeny])
  })
})

describe("formatAdditionalDirectories", () => {
  test("lists roots with descriptions and primary path guidance", () => {
    const text = formatAdditionalDirectories(
      [
        { path: repo, description: "frontend" },
        { path: primary },
      ],
      primary,
    )
    expect(text).toContain("<additional_directories>")
    expect(text).toContain(`- ${repo} - frontend`)
    expect(text).toContain(`- ${primary}\n`)
    expect(text).toContain(`primary working directory is ${primary}`)
    expect(text).toContain("absolute paths")
    expect(text).toContain("glob and grep")
    expect(text).toContain("workdir")
    expect(text).toContain("</additional_directories>")
    expect(text).not.toContain("undefined")
  })
})
