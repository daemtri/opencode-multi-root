import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin, { multiRootRpc } from "../index.ts"
import { directoryRules, type PermissionRule } from "../src/directories.ts"
import {
  APPLIED_METADATA_KEY,
  PROJECTS_STORAGE_KEY,
  PROJECTS_STORAGE_VERSION,
  type Project,
} from "../src/projects.ts"

interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

interface SessionState {
  id: string
  location: { directory: string }
  metadata?: Record<string, any>
  permissions?: Rule[]
}

interface HarnessOptions {
  primary: string
  metadata?: Record<string, any>
  permissions?: Rule[]
  projects?: readonly Project[]
}

interface RpcRegistration {
  readonly definition: any
  readonly handlers: Record<string, (input: any, context: any) => Promise<any>>
}

type RpcResult =
  | { readonly ok: true; readonly value: any }
  | { readonly ok: false; readonly error: { readonly type: string; readonly message: string; readonly data: unknown } }

const RPC_ID = "opencode.multi-root"
const RPC_METHODS = ["addDirectory", "createProject", "deleteProject", "removeDirectory", "renameProject", "state"]
const RPC_ERROR_NAMES = [
  "directory_in_use",
  "duplicate_name",
  "failed",
  "invalid_name",
  "invalid_path",
  "not_found",
  "project_not_found",
  "session_not_found",
]

const WEB_DIR = "D:/work/web"
const API_DIR = "D:/work/api"
const UI_DIR = "D:/work/web/packages/ui"
const OTHER_DIR = "D:/work/other"
const LEGACY_KEY = "opencode.multiRoot.directories"
const bashRule: Rule = { action: "bash", resource: "*", effect: "deny" }
const customRule: Rule = { action: "external_directory", resource: "D:/custom/*", effect: "deny" }

let root: string
let primary: string
let repo: string
let other: string
let work: string
let app: string
let outside: string
let alias: string | undefined

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "multi-root-plugin-")))
  primary = path.join(root, "primary")
  repo = path.join(root, "repo")
  other = path.join(root, "other")
  work = path.join(root, "work")
  app = path.join(work, "app")
  outside = path.join(root, "outside")
  await fs.mkdir(primary, { recursive: true })
  await fs.mkdir(repo, { recursive: true })
  await fs.mkdir(other, { recursive: true })
  await fs.mkdir(app, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(primary, "not-a-dir.txt"), "file")
  const link = path.join(root, "repo-link")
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

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function expectRpcError(result: RpcResult, type: string, message?: string | RegExp) {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.error.type).toBe(type)
  expect(result.error.data).toBeNull()
  if (typeof message === "string") expect(result.error.message).toContain(message)
  else if (message) expect(result.error.message).toMatch(message)
}

function project(id: string, name: string, directories: Project["directories"]): Project {
  return { id, name, directories }
}

async function createHarness(options: HarnessOptions) {
  const storageData = new Map<string, any>()
  if (options.projects !== undefined) {
    storageData.set(PROJECTS_STORAGE_KEY, {
      version: PROJECTS_STORAGE_VERSION,
      projects: structuredClone(options.projects),
    })
  }
  let storageGetError: Error | null = null
  let storageSetError: Error | null = null
  let sessionGetError: Error | null = null

  const state: SessionState = {
    id: "ses_test",
    location: { directory: options.primary },
    metadata: options.metadata === undefined ? undefined : structuredClone(options.metadata),
    permissions: options.permissions === undefined ? undefined : structuredClone(options.permissions),
  }
  const hooks = new Map<string, Array<(event: any) => Promise<void> | void>>()
  const tools = new Map<string, any>()
  const rpcs = new Map<string, RpcRegistration>()
  const updates: any[] = []
  const asserts: any[] = []
  let toolTransforms = 0

  const storage = {
    async get(key: string) {
      await delay(2)
      if (storageGetError) throw storageGetError
      const value = storageData.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    async set(key: string, value: any) {
      await delay(2)
      if (storageSetError) throw storageSetError
      storageData.set(key, structuredClone(value))
    },
    async remove(key: string) {
      await delay(2)
      if (storageSetError) throw storageSetError
      storageData.delete(key)
    },
    async scan(scanOptions: { prefix: string; after?: string; limit?: number }) {
      await delay(2)
      if (storageGetError) throw storageGetError
      const entries = [...storageData.entries()]
        .filter(([key]) => key.startsWith(scanOptions.prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, value: structuredClone(value) }))
      const filtered = scanOptions.after ? entries.filter((entry) => entry.key > scanOptions.after!) : entries
      const limit = scanOptions.limit ?? 100
      const page = filtered.slice(0, limit)
      return { entries: page, ...(filtered.length > limit ? { next: page[page.length - 1]!.key } : {}) }
    },
  }

  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        await delay(2)
        if (sessionGetError) throw sessionGetError
        if (sessionID !== state.id) throw new Error(`Session not found: ${sessionID}`)
        return structuredClone(state)
      },
      update: async (input: any) => {
        await delay(2)
        updates.push(structuredClone(input))
        if (input.metadata !== undefined) state.metadata = structuredClone(input.metadata)
        if (input.permissions !== undefined) state.permissions = structuredClone(input.permissions)
      },
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        hooks.set(name, [...(hooks.get(name) ?? []), callback])
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        toolTransforms += 1
        callback({
          add: (tool: any) => tools.set(tool.name, tool),
          update: () => {},
          remove: () => {},
        })
        return { dispose: async () => {} }
      },
    },
    permission: {
      assert: async (input: any) => {
        asserts.push(structuredClone(input))
      },
    },
    rpc: {
      register: async (definition: any, handlers: Record<string, (input: any, context: any) => Promise<any>>) => {
        rpcs.set(definition.id, { definition, handlers })
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    storage,
    location: { directory: state.location.directory },
    options: {},
  }

  await (plugin as any).setup(ctx)

  return {
    state,
    hooks,
    tools,
    rpcs,
    updates,
    asserts,
    storageData,
    get toolTransforms() {
      return toolTransforms
    },
    setProjects(projects: readonly Project[]) {
      storageData.set(PROJECTS_STORAGE_KEY, {
        version: PROJECTS_STORAGE_VERSION,
        projects: structuredClone(projects),
      })
    },
    setRawProjects(raw: unknown) {
      storageData.set(PROJECTS_STORAGE_KEY, raw === undefined ? undefined : structuredClone(raw))
    },
    storageValue() {
      const value = storageData.get(PROJECTS_STORAGE_KEY)
      return value === undefined ? undefined : structuredClone(value)
    },
    setSessionDirectory(directory: string) {
      state.location.directory = directory
    },
    setSessionPermissions(permissions: Rule[] | undefined) {
      state.permissions = permissions === undefined ? undefined : structuredClone(permissions)
    },
    setStorageGetError(error: Error | null) {
      storageGetError = error
    },
    setStorageSetError(error: Error | null) {
      storageSetError = error
    },
    setSessionGetError(error: Error | null) {
      sessionGetError = error
    },
    async callRpc(method: string, input: any): Promise<RpcResult> {
      const registration = rpcs.get(RPC_ID)
      if (!registration) throw new Error(`RPC not registered: ${RPC_ID}`)
      const definition = registration.definition.methods[method]
      const handler = registration.handlers[method]
      if (!definition || !handler) throw new Error(`Unknown RPC method: ${method}`)
      const returned = await handler(input, {
        signal: new AbortController().signal,
        error: (type: string, message: string, data?: unknown) => ({
          __returnedRpcError: true as const,
          type,
          message,
          data,
        }),
      })
      if (returned && typeof returned === "object" && returned.__returnedRpcError === true) {
        if (!definition.errors || !Object.hasOwn(definition.errors, returned.type)) {
          throw new Error(`Undeclared RPC error: ${returned.type}`)
        }
        return {
          ok: false,
          error: { type: returned.type, message: returned.message, data: returned.data },
        }
      }
      return { ok: true, value: returned }
    },
    async runHook(name: string) {
      const event = { sessionID: state.id, system: [] as Array<{ type: "text"; text: string }> }
      for (const callback of hooks.get(name) ?? []) await callback(event)
      return event
    },
  }
}

describe("plugin registration", () => {
  test("registers hooks and the project RPCs without any tools", async () => {
    const h = await createHarness({ primary })
    expect(h.toolTransforms).toBe(0)
    expect(h.tools.size).toBe(0)
    expect(multiRootRpc.id).toBe(RPC_ID)
    const registration = h.rpcs.get(RPC_ID)
    expect(registration).toBeDefined()
    const methods = registration!.definition.methods
    expect(Object.keys(methods).sort()).toEqual(RPC_METHODS)
    for (const name of RPC_METHODS) {
      expect(Object.keys(methods[name].errors).sort()).toEqual(RPC_ERROR_NAMES)
    }
    for (const name of ["context", "compaction", "generate"]) {
      expect(h.hooks.get(name)?.length ?? 0).toBeGreaterThan(0)
    }
  })
})

describe("context hooks", () => {
  const projects = [
    project("p1", "Shop", [
      { path: WEB_DIR, description: "前端" },
      { path: API_DIR, description: "后端" },
    ]),
  ]

  test("injects the project directories with notes and permissions on all three hooks", async () => {
    const h = await createHarness({
      primary: WEB_DIR,
      projects,
      metadata: { other: true, [LEGACY_KEY]: [{ path: "D:/legacy", description: "Old" }] },
      permissions: [bashRule],
    })

    for (const hookName of ["context", "compaction", "generate"]) {
      const event = await h.runHook(hookName)
      expect(event.system).toHaveLength(1)
      const text = event.system[0]!.text
      expect(text).toContain("<additional_directories>")
      expect(text).toContain('project "Shop"')
      expect(text).toContain(`- ${API_DIR} - 后端`)
      expect(text).not.toContain(`- ${WEB_DIR}`)
      expect(text).toContain("absolute paths")
      expect(text).toContain("glob and grep")
      expect(text).toContain("workdir")
      expect(text).toContain("</additional_directories>")
    }

    expect(h.updates).toHaveLength(1)
    const update = h.updates[0]
    expect(update.permissions).toEqual([...directoryRules({ path: API_DIR }), bashRule])
    expect(h.state.metadata?.[APPLIED_METADATA_KEY]).toEqual([{ path: API_DIR, description: "后端" }])
    expect(h.state.metadata?.other).toBe(true)
    expect(h.state.metadata?.[LEGACY_KEY]).toEqual([{ path: "D:/legacy", description: "Old" }])
  })

  test("does not update the session again on repeated hooks", async () => {
    const h = await createHarness({ primary: WEB_DIR, projects, permissions: [bashRule] })
    await h.runHook("context")
    expect(h.updates).toHaveLength(1)
    await h.runHook("compaction")
    await h.runHook("generate")
    expect(h.updates).toHaveLength(1)
  })

  test("keeps the parent project directory when the session lives in a subdirectory", async () => {
    const h = await createHarness({ primary: UI_DIR, projects })
    const event = await h.runHook("context")
    expect(event.system).toHaveLength(1)
    const text = event.system[0]!.text
    expect(text).toContain(`- ${WEB_DIR} - 前端`)
    expect(text).toContain(`- ${API_DIR} - 后端`)
    expect(h.state.metadata?.[APPLIED_METADATA_KEY]).toEqual([
      { path: WEB_DIR, description: "前端" },
      { path: API_DIR, description: "后端" },
    ])
    expect(h.state.permissions).toEqual([
      ...directoryRules({ path: WEB_DIR }),
      ...directoryRules({ path: API_DIR }),
    ])
  })

  test("injects nothing when the session matches no project", async () => {
    const h = await createHarness({ primary: OTHER_DIR, projects })
    const event = await h.runHook("context")
    expect(event.system).toEqual([])
    expect(h.updates).toHaveLength(0)
  })

  test("removes previously applied permissions and metadata when the session no longer matches", async () => {
    const h = await createHarness({
      primary: OTHER_DIR,
      projects,
      metadata: { keep: 1, [APPLIED_METADATA_KEY]: [{ path: API_DIR, description: "后端" }] },
      permissions: [...directoryRules({ path: API_DIR }), bashRule, customRule],
    })
    const event = await h.runHook("context")
    expect(event.system).toEqual([])
    expect(h.state.permissions).toEqual([bashRule, customRule])
    expect(h.state.metadata?.keep).toBe(1)
    expect(h.state.metadata && Object.hasOwn(h.state.metadata, APPLIED_METADATA_KEY)).toBe(false)
    expect(h.updates).toHaveLength(1)
  })

  test("revokes permissions when a project directory is removed or the project is deleted", async () => {
    const h = await createHarness({ primary: WEB_DIR, projects, permissions: [bashRule] })
    await h.runHook("context")
    expect(h.state.permissions).toEqual([...directoryRules({ path: API_DIR }), bashRule])

    h.setProjects([project("p1", "Shop", [{ path: WEB_DIR, description: "前端" }])])
    let event = await h.runHook("context")
    expect(event.system).toEqual([])
    expect(h.state.permissions).toEqual([bashRule])
    expect(h.state.metadata && Object.hasOwn(h.state.metadata, APPLIED_METADATA_KEY)).toBe(false)

    h.setProjects(projects)
    event = await h.runHook("context")
    expect(event.system).toHaveLength(1)
    expect(h.state.permissions).toEqual([...directoryRules({ path: API_DIR }), bashRule])

    h.setProjects([])
    event = await h.runHook("context")
    expect(event.system).toEqual([])
    expect(h.state.permissions).toEqual([bashRule])
    expect(h.state.metadata && Object.hasOwn(h.state.metadata, APPLIED_METADATA_KEY)).toBe(false)
  })

  test("refreshes injected notes without rewriting metadata and repairs missing permissions", async () => {
    const h = await createHarness({ primary: WEB_DIR, projects, permissions: [bashRule] })
    await h.runHook("context")
    expect(h.updates).toHaveLength(1)

    h.setProjects([
      project("p1", "Shop", [
        { path: WEB_DIR, description: "前端" },
        { path: API_DIR, description: "新备注" },
      ]),
    ])
    let event = await h.runHook("context")
    expect(event.system[0]!.text).toContain("新备注")
    expect(h.updates).toHaveLength(1)

    h.setSessionPermissions([bashRule])
    event = await h.runHook("context")
    expect(event.system).toHaveLength(1)
    expect(h.updates).toHaveLength(2)
    expect(h.updates[1]).toEqual({
      sessionID: h.state.id,
      permissions: [...directoryRules({ path: API_DIR }), bashRule],
    })
    expect(h.state.metadata?.[APPLIED_METADATA_KEY]).toEqual([{ path: API_DIR, description: "后端" }])
  })

  test("skips silently when the session cannot be loaded", async () => {
    const h = await createHarness({ primary: WEB_DIR, projects })
    h.setSessionGetError(new Error("session unavailable"))
    const event = await h.runHook("context")
    expect(event.system).toEqual([])
    expect(h.updates).toHaveLength(0)
  })

  test("treats malformed stored projects as empty without throwing", async () => {
    const h = await createHarness({ primary: WEB_DIR })
    h.setRawProjects("broken")
    let event = await h.runHook("context")
    expect(event.system).toEqual([])

    h.setRawProjects({ version: 1, projects: [{ id: "bad", name: "", directories: [] }, null, 42] })
    event = await h.runHook("context")
    expect(event.system).toEqual([])
  })
})

describe("RPC: state and project lifecycle", () => {
  test("state returns an empty list and null project id for empty storage", async () => {
    const h = await createHarness({ primary })
    expect(await h.callRpc("state", { sessionID: "ses_test" })).toEqual({
      ok: true,
      value: { projects: [], currentProjectID: null },
    })
    expectRpcError(await h.callRpc("state", { sessionID: "missing" }), "session_not_found")
  })

  test("createProject normalizes names, rejects empty and duplicate names", async () => {
    const h = await createHarness({ primary })
    const created = await h.callRpc("createProject", { sessionID: "ses_test", name: "  My   Project  " })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.project).toEqual({ id: expect.any(String), name: "My Project", directories: [] })
    expect(created.value.projects).toEqual([created.value.project])
    expect(created.value.currentProjectID).toBeNull()
    expect(h.storageValue()).toEqual({
      version: PROJECTS_STORAGE_VERSION,
      projects: [created.value.project],
    })

    expectRpcError(await h.callRpc("createProject", { sessionID: "ses_test", name: "   " }), "invalid_name")
    expectRpcError(await h.callRpc("createProject", { sessionID: "ses_test", name: "" }), "invalid_name")
    expectRpcError(await h.callRpc("createProject", { sessionID: "ses_test", name: "my project" }), "duplicate_name")
    expectRpcError(await h.callRpc("createProject", { sessionID: "ses_test", name: "MY   PROJECT" }), "duplicate_name")
  })

  test("renameProject validates existence, duplicates and keeps own name allowed", async () => {
    const h = await createHarness({ primary })
    const a = await h.callRpc("createProject", { sessionID: "ses_test", name: "Alpha" })
    const b = await h.callRpc("createProject", { sessionID: "ses_test", name: "Beta" })
    if (!a.ok || !b.ok) throw new Error("setup failed")

    const renamed = await h.callRpc("renameProject", {
      sessionID: "ses_test",
      projectID: a.value.project.id,
      name: "  Renamed   Alpha ",
    })
    expect(renamed.ok).toBe(true)
    if (!renamed.ok) return
    expect(renamed.value.project.name).toBe("Renamed Alpha")
    expect(renamed.value.projects.map((entry: Project) => entry.name)).toEqual(["Renamed Alpha", "Beta"])

    expectRpcError(
      await h.callRpc("renameProject", { sessionID: "ses_test", projectID: "missing", name: "X" }),
      "project_not_found",
    )
    expectRpcError(
      await h.callRpc("renameProject", { sessionID: "ses_test", projectID: b.value.project.id, name: "renamed alpha" }),
      "duplicate_name",
    )
    expectRpcError(
      await h.callRpc("renameProject", { sessionID: "ses_test", projectID: a.value.project.id, name: "  " }),
      "invalid_name",
    )
    const sameName = await h.callRpc("renameProject", {
      sessionID: "ses_test",
      projectID: b.value.project.id,
      name: "  Beta ",
    })
    expect(sameName.ok).toBe(true)
  })

  test("deleteProject removes the project and updates currentProjectID", async () => {
    const h = await createHarness({ primary })
    const created = await h.callRpc("createProject", { sessionID: "ses_test", name: "Here" })
    if (!created.ok) throw new Error("setup failed")
    const projectID = created.value.project.id
    const added = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: primary })
    expect(added.ok).toBe(true)
    if (added.ok) expect(added.value.currentProjectID).toBe(projectID)

    const deleted = await h.callRpc("deleteProject", { sessionID: "ses_test", projectID })
    expect(deleted.ok).toBe(true)
    if (!deleted.ok) return
    expect(deleted.value.projects).toEqual([])
    expect(deleted.value.currentProjectID).toBeNull()
    expectRpcError(
      await h.callRpc("deleteProject", { sessionID: "ses_test", projectID }),
      "project_not_found",
    )
  })
})

describe("RPC: directories", () => {
  test("addDirectory adds, preserves, updates and clears notes", async () => {
    const h = await createHarness({ primary })
    const created = await h.callRpc("createProject", { sessionID: "ses_test", name: "Shop" })
    if (!created.ok) throw new Error("setup failed")
    const projectID = created.value.project.id

    const first = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: repo })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.value.added).toBe(true)
    expect(first.value.updated).toBe(false)
    expect(first.value.path).toBe(repo)
    expect(first.value.project.directories).toEqual([{ path: repo }])
    expect(first.value.currentProjectID).toBeNull()

    const silent = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: repo })
    expect(silent.ok).toBe(true)
    if (!silent.ok) return
    expect(silent.value.added).toBe(false)
    expect(silent.value.updated).toBe(false)
    expect(silent.value.project.directories).toEqual([{ path: repo }])

    const described = await h.callRpc("addDirectory", {
      sessionID: "ses_test",
      projectID,
      path: repo,
      description: "  Backend   API ",
    })
    expect(described.ok).toBe(true)
    if (!described.ok) return
    expect(described.value.updated).toBe(true)
    expect(described.value.added).toBe(false)
    expect(described.value.project.directories[0].description).toBe("Backend API")

    const preserved = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: repo })
    expect(preserved.ok).toBe(true)
    if (!preserved.ok) return
    expect(preserved.value.updated).toBe(false)
    expect(preserved.value.project.directories[0].description).toBe("Backend API")

    const cleared = await h.callRpc("addDirectory", {
      sessionID: "ses_test",
      projectID,
      path: repo,
      description: "",
    })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(cleared.value.updated).toBe(true)
    expect(cleared.value.project.directories[0].description).toBeUndefined()
  })

  test("addDirectory rejects directories owned by another project and invalid paths", async () => {
    const h = await createHarness({ primary })
    const first = await h.callRpc("createProject", { sessionID: "ses_test", name: "First" })
    const second = await h.callRpc("createProject", { sessionID: "ses_test", name: "Second" })
    if (!first.ok || !second.ok) throw new Error("setup failed")
    const firstID = first.value.project.id
    const secondID = second.value.project.id
    expect((await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: firstID, path: repo })).ok).toBe(true)

    expectRpcError(
      await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: secondID, path: repo }),
      "directory_in_use",
    )
    if (alias) {
      expectRpcError(
        await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: secondID, path: alias }),
        "directory_in_use",
      )
    }

    expectRpcError(
      await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: secondID, path: path.join(root, "missing") }),
      "invalid_path",
    )
    expectRpcError(
      await h.callRpc("addDirectory", {
        sessionID: "ses_test",
        projectID: secondID,
        path: path.join(primary, "not-a-dir.txt"),
      }),
      "invalid_path",
    )
    expectRpcError(
      await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: secondID, path: "bad*" }),
      "invalid_path",
    )
    expectRpcError(
      await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: "missing", path: other }),
      "project_not_found",
    )

    const relative = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: secondID, path: "../other" })
    expect(relative.ok).toBe(true)
    if (relative.ok) expect(relative.value.path).toBe(other)

    const current = await h.callRpc("createProject", { sessionID: "ses_test", name: "Here" })
    if (!current.ok) throw new Error("setup failed")
    const hereID = current.value.project.id
    const added = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: hereID, path: primary })
    expect(added.ok).toBe(true)
    if (added.ok) expect(added.value.currentProjectID).toBe(hereID)
  })

  test("removeDirectory removes configured, missing-on-disk and rejects unknown entries", async () => {
    const h = await createHarness({ primary })
    const created = await h.callRpc("createProject", { sessionID: "ses_test", name: "Shop" })
    if (!created.ok) throw new Error("setup failed")
    const projectID = created.value.project.id
    await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: repo })
    await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: other })

    const removed = await h.callRpc("removeDirectory", { sessionID: "ses_test", projectID, path: repo })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.value.path).toBe(repo)
    expect(removed.value.project.directories).toEqual([{ path: other }])
    expect(removed.value.projects[0].directories).toEqual([{ path: other }])

    expectRpcError(
      await h.callRpc("removeDirectory", { sessionID: "ses_test", projectID, path: repo }),
      "not_found",
      other,
    )
    expectRpcError(
      await h.callRpc("removeDirectory", { sessionID: "ses_test", projectID: "missing", path: other }),
      "project_not_found",
    )
    expectRpcError(
      await h.callRpc("removeDirectory", { sessionID: "ses_test", projectID, path: "bad*" }),
      "invalid_path",
    )

    const empty = await h.callRpc("createProject", { sessionID: "ses_test", name: "Empty" })
    if (!empty.ok) throw new Error("setup failed")
    expectRpcError(
      await h.callRpc("removeDirectory", {
        sessionID: "ses_test",
        projectID: empty.value.project.id,
        path: repo,
      }),
      "not_found",
    )

    const doomed = path.join(root, "doomed")
    await fs.mkdir(doomed)
    await h.callRpc("addDirectory", { sessionID: "ses_test", projectID, path: doomed })
    await fs.rm(doomed, { recursive: true, force: true })
    const removedGone = await h.callRpc("removeDirectory", { sessionID: "ses_test", projectID, path: doomed })
    expect(removedGone.ok).toBe(true)
    if (removedGone.ok) expect(removedGone.value.project.directories).toEqual([{ path: other }])
  })
})

describe("RPC: matching, concurrency and failures", () => {
  test("currentProjectID follows the most specific matching project and session directory", async () => {
    const h = await createHarness({ primary: app })
    const parent = await h.callRpc("createProject", { sessionID: "ses_test", name: "Parent" })
    if (!parent.ok) throw new Error("setup failed")
    const parentID = parent.value.project.id
    const parentAdd = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: parentID, path: work })
    expect(parentAdd.ok).toBe(true)
    if (parentAdd.ok) expect(parentAdd.value.currentProjectID).toBe(parentID)

    const child = await h.callRpc("createProject", { sessionID: "ses_test", name: "Child" })
    if (!child.ok) throw new Error("setup failed")
    const childID = child.value.project.id
    const childAdd = await h.callRpc("addDirectory", { sessionID: "ses_test", projectID: childID, path: app })
    expect(childAdd.ok).toBe(true)
    if (childAdd.ok) expect(childAdd.value.currentProjectID).toBe(childID)

    const state = await h.callRpc("state", { sessionID: "ses_test" })
    expect(state.ok).toBe(true)
    if (state.ok) expect(state.value.currentProjectID).toBe(childID)

    const deleted = await h.callRpc("deleteProject", { sessionID: "ses_test", projectID: childID })
    expect(deleted.ok).toBe(true)
    if (deleted.ok) expect(deleted.value.currentProjectID).toBe(parentID)

    h.setSessionDirectory(outside)
    const moved = await h.callRpc("state", { sessionID: "ses_test" })
    expect(moved.ok).toBe(true)
    if (moved.ok) expect(moved.value.currentProjectID).toBeNull()
  })

  test("serializes concurrent writes without losing projects or directories", async () => {
    const h = await createHarness({ primary })
    const base = await h.callRpc("createProject", { sessionID: "ses_test", name: "Base" })
    if (!base.ok) throw new Error("setup failed")
    const baseID = base.value.project.id

    const results = await Promise.all([
      h.callRpc("createProject", { sessionID: "ses_test", name: "Alpha" }),
      h.callRpc("createProject", { sessionID: "ses_test", name: "Beta" }),
      h.callRpc("addDirectory", { sessionID: "ses_test", projectID: baseID, path: repo }),
      h.callRpc("addDirectory", { sessionID: "ses_test", projectID: baseID, path: other }),
    ])
    for (const result of results) expect(result.ok).toBe(true)

    const state = await h.callRpc("state", { sessionID: "ses_test" })
    expect(state.ok).toBe(true)
    if (!state.ok) return
    expect(state.value.projects.map((entry: Project) => entry.name).sort()).toEqual(["Alpha", "Base", "Beta"])
    const baseProject = state.value.projects.find((entry: Project) => entry.id === baseID)
    expect(baseProject.directories.map((entry: any) => entry.path).sort()).toEqual([other, repo].sort())
  })

  test("returns failed when storage writes fail", async () => {
    const h = await createHarness({ primary })
    h.setStorageSetError(new Error("disk full"))
    expectRpcError(
      await h.callRpc("createProject", { sessionID: "ses_test", name: "Broken" }),
      "failed",
      "disk full",
    )
    const created = await h.callRpc("state", { sessionID: "ses_test" })
    expect(created.ok).toBe(true)
    if (created.ok) expect(created.value.projects).toEqual([])
  })
})
