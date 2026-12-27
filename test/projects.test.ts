import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { readDirectoryList, serializeDirectories, type AdditionalDirectory } from "../src/directories.ts"
import {
  APPLIED_METADATA_KEY,
  PROJECTS_STORAGE_KEY,
  PROJECTS_STORAGE_VERSION,
  findCurrentProject,
  formatProjectDirectories,
  normalizeProjectName,
  normalizeStoredProjects,
  projectNameKey,
  readAppliedDirectories,
  resolveSessionProject,
  sameDirectoryTargets,
  serializeProjects,
  sessionDirectoryKeys,
  withAppliedDirectories,
  withoutAppliedDirectories,
  type Project,
} from "../src/projects.ts"

let root: string
let web: string
let api: string
let web2: string
let nested: string
let alias: string | undefined

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "multi-root-projects-")))
  web = path.join(root, "web")
  api = path.join(root, "api")
  web2 = path.join(root, "web2")
  nested = path.join(web, "packages", "ui")
  await fs.mkdir(web, { recursive: true })
  await fs.mkdir(api, { recursive: true })
  await fs.mkdir(web2, { recursive: true })
  await fs.mkdir(nested, { recursive: true })
  const link = path.join(root, "web-link")
  try {
    await fs.symlink(web, link, process.platform === "win32" ? "junction" : "dir")
    alias = link
  } catch {
    alias = undefined
  }
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

function project(id: string, name: string, directories: AdditionalDirectory[]): Project {
  return { id, name, directories }
}

describe("readDirectoryList", () => {
  test("normalizes strings and entries, ignores invalid items and deduplicates", () => {
    const input = [
      web,
      { path: api, description: "  Backend   API  " },
      { path: path.join(root, "with-real"), realPath: path.join(root, "target") },
      null,
      42,
      {},
      { path: "" },
      "relative/repo",
      path.join(root, "*"),
      { path: web, description: "duplicate" },
    ]
    expect(readDirectoryList(input)).toEqual([
      { path: web },
      { path: api, description: "Backend API" },
      { path: path.join(root, "with-real"), realPath: path.join(root, "target") },
    ])
  })

  test("returns an empty list for non-array input", () => {
    expect(readDirectoryList(undefined)).toEqual([])
    expect(readDirectoryList(null)).toEqual([])
    expect(readDirectoryList("oops")).toEqual([])
    expect(readDirectoryList({ path: web })).toEqual([])
  })

  test("deduplicates entries pointing at the same real path", () => {
    const input = [{ path: web }, { path: path.join(root, "alias-spelling"), realPath: web }]
    expect(readDirectoryList(input)).toEqual([{ path: web }])
  })
})

describe("project names", () => {
  test("collapses whitespace and rejects empty names", () => {
    expect(normalizeProjectName("  My   Project \t ")).toBe("My Project")
    expect(normalizeProjectName("Shop")).toBe("Shop")
    expect(normalizeProjectName("   ")).toBeUndefined()
    expect(normalizeProjectName("")).toBeUndefined()
    expect(normalizeProjectName(null)).toBeUndefined()
    expect(normalizeProjectName({})).toBeUndefined()
  })

  test("builds case-insensitive comparison keys", () => {
    expect(projectNameKey("  My   PROJECT ")).toBe("my project")
    expect(projectNameKey("   ")).toBe("")
  })
})

describe("normalizeStoredProjects", () => {
  test("tolerates malformed roots without throwing", () => {
    expect(normalizeStoredProjects(undefined)).toEqual([])
    expect(normalizeStoredProjects(null)).toEqual([])
    expect(normalizeStoredProjects("oops")).toEqual([])
    expect(normalizeStoredProjects([])).toEqual([])
    expect(normalizeStoredProjects({ projects: "oops" })).toEqual([])
    expect(PROJECTS_STORAGE_KEY).toBe("projects")
    expect(PROJECTS_STORAGE_VERSION).toBe(1)
  })

  test("keeps valid projects and ignores invalid or duplicate entries", () => {
    const raw = {
      version: 1,
      projects: [
        { id: "p1", name: "  Shop  ", directories: [web, { path: api, description: "Backend" }, "relative/bad"] },
        { id: "", name: "Missing id", directories: [] },
        { id: "p2", name: "   ", directories: [api] },
        { id: "p3", name: "No directories", directories: "oops" },
        { id: "p1", name: "Duplicate id", directories: [web2] },
        { id: "p4", name: "  shop ", directories: [web2] },
        { id: "p5", name: "Other", directories: [api, web2] },
        null,
        42,
      ],
    }
    expect(normalizeStoredProjects(raw)).toEqual([
      { id: "p1", name: "Shop", directories: [{ path: web }, { path: api, description: "Backend" }] },
      { id: "p3", name: "No directories", directories: [] },
      { id: "p5", name: "Other", directories: [{ path: web2 }] },
    ])
  })

  test("serializes projects into the versioned storage shape", () => {
    const parsed = JSON.parse(
      JSON.stringify(serializeProjects([project("p1", "Shop", [{ path: web, description: "Frontend" }, { path: api }])])),
    )
    expect(parsed).toEqual({
      version: 1,
      projects: [
        {
          id: "p1",
          name: "Shop",
          directories: [{ path: web, description: "Frontend" }, { path: api }],
        },
      ],
    })
  })
})

describe("session directory matching", () => {
  test("returns lexical and real path keys for an existing directory", async () => {
    const keys = await sessionDirectoryKeys(web)
    expect(keys).toContain(pathKeyForTest(web))
    if (alias) {
      const aliasKeys = await sessionDirectoryKeys(alias)
      expect(aliasKeys).toContain(pathKeyForTest(alias))
      expect(aliasKeys).toContain(pathKeyForTest(web))
    }
  })

  test("falls back to the lexical key when the directory no longer exists", async () => {
    const gone = path.join(root, "deleted-session")
    await fs.mkdir(gone)
    await fs.rm(gone, { recursive: true })
    expect(await sessionDirectoryKeys(gone)).toEqual([pathKeyForTest(gone)])
  })

  test("matches exact and nested session directories and excludes the primary root", async () => {
    const projects = [project("p1", "Shop", [{ path: web, description: "Frontend" }, { path: api, description: "Backend" }])]

    const exact = await resolveSessionProject(projects, web)
    expect(exact?.project.id).toBe("p1")
    expect(exact?.directories).toEqual([{ path: api, description: "Backend" }])

    const nestedMatch = await resolveSessionProject(projects, nested)
    expect(nestedMatch?.project.id).toBe("p1")
    expect(nestedMatch?.directories).toEqual([
      { path: web, description: "Frontend" },
      { path: api, description: "Backend" },
    ])
  })

  test("does not match sibling directories sharing a prefix", async () => {
    const projects = [project("p1", "Web", [{ path: web }])]
    expect(await resolveSessionProject(projects, web2)).toBeUndefined()
  })

  test("matches through stored real paths and symlinked session directories", async () => {
    const unreachable = path.join(root, "unreachable-spelling")
    const viaReal = [project("p1", "Web", [{ path: unreachable, realPath: web }])]
    expect((await resolveSessionProject(viaReal, web))?.project.id).toBe("p1")

    if (alias) {
      const plain = [project("p1", "Web", [{ path: web }])]
      expect((await resolveSessionProject(plain, alias))?.project.id).toBe("p1")
    }
  })

  test("matches stored directories that no longer exist on disk", async () => {
    const gone = path.join(root, "removed-repo")
    await fs.mkdir(gone)
    await fs.rm(gone, { recursive: true })
    const projects = [project("p1", "Gone", [{ path: gone, description: "Removed" }])]
    const match = await resolveSessionProject(projects, gone)
    expect(match?.project.id).toBe("p1")
    expect(match?.directories).toEqual([])
    expect(await resolveSessionProject(projects, path.join(gone, "nested"))).toBeDefined()
  })

  test("prefers the most specific matching project and falls back to list order", () => {
    const parent = project("parent", "Parent", [{ path: root }])
    const child = project("child", "Child", [{ path: web }])
    expect(findCurrentProject([parent, child], [pathKeyForTest(nested)])?.project.id).toBe("child")
    expect(findCurrentProject([child, parent], [pathKeyForTest(nested)])?.project.id).toBe("child")

    const first = project("first", "First", [{ path: api }])
    const second = project("second", "Second", [{ path: api }])
    expect(findCurrentProject([first, second], [pathKeyForTest(api)])?.project.id).toBe("first")
  })

  test("matches Windows-style paths case-insensitively with either slash", () => {
    if (process.platform !== "win32") return
    const projects = [
      project("p1", "Shop", [{ path: "D:\\Work\\Web" }, { path: "D:\\Work\\API" }]),
    ]
    const found = findCurrentProject(projects, [pathKeyForTest("d:/work/web/packages/ui")])
    expect(found?.project.id).toBe("p1")
    expect(findCurrentProject(projects, [pathKeyForTest("d:/work/web2")])).toBeUndefined()
    expect(findCurrentProject(projects, [pathKeyForTest("d:\\WORK\\API")])?.project.id).toBe("p1")
  })

  test("returns an empty injected list when only the primary directory exists", async () => {
    const projects = [project("p1", "Web", [{ path: web }])]
    const match = await resolveSessionProject(projects, web)
    expect(match?.project.id).toBe("p1")
    expect(match?.directories).toEqual([])
  })
})

describe("applied metadata helpers", () => {
  function entries(): AdditionalDirectory[] {
    return [
      { path: web, description: "Frontend" },
      { path: api, realPath: path.join(root, "real-api") },
    ]
  }

  test("reads applied directories tolerantly", () => {
    expect(readAppliedDirectories(undefined)).toEqual([])
    expect(readAppliedDirectories({ [APPLIED_METADATA_KEY]: "oops" })).toEqual([])
    expect(readAppliedDirectories({ [APPLIED_METADATA_KEY]: [web, { path: api, description: "Backend" }] })).toEqual([
      { path: web },
      { path: api, description: "Backend" },
    ])
  })

  test("writes and removes the applied key without mutating the original metadata", () => {
    const original: Record<string, any> = { other: true }
    const next = withAppliedDirectories(original, entries())
    expect(next).toEqual({
      other: true,
      [APPLIED_METADATA_KEY]: serializeDirectories(entries()),
    })
    expect(original).toEqual({ other: true })
    expect(next).not.toBe(original)

    const cleared = withoutAppliedDirectories(next)
    expect(cleared).toEqual({ other: true })
    expect(next[APPLIED_METADATA_KEY]).toBeDefined()
    expect(withoutAppliedDirectories(undefined)).toEqual({})

    const removedByEmpty = withAppliedDirectories(next, [])
    expect(removedByEmpty).toEqual({ other: true })
  })

  test("compares directory targets ignoring order and descriptions", () => {
    expect(sameDirectoryTargets(entries(), [{ path: api, realPath: path.join(root, "real-api") }, { path: web, description: "Changed" }])).toBe(true)
    expect(sameDirectoryTargets(entries(), [{ path: web, description: "Frontend" }])).toBe(false)
    expect(sameDirectoryTargets([], [])).toBe(true)
  })
})

describe("formatProjectDirectories", () => {
  test("lists project directories with notes and the usage guidance", () => {
    const text = formatProjectDirectories(
      [
        { path: web, description: "Frontend" },
        { path: api },
      ],
      web,
      "Shop",
    )
    expect(text).toContain("<additional_directories>")
    expect(text).toContain('project "Shop"')
    expect(text).toContain(`working directory is ${web}`)
    expect(text).toContain(`- ${web} - Frontend`)
    expect(text).toContain(`- ${api}\n`)
    expect(text).toContain("absolute paths")
    expect(text).toContain("glob and grep")
    expect(text).toContain("workdir")
    expect(text).toContain("current request scope")
    expect(text).toContain("</additional_directories>")
    expect(text).not.toContain("undefined")
  })
})

function pathKeyForTest(value: string): string {
  const normalized = value.replaceAll("\\", "/")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
