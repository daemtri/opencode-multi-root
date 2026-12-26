import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "../index.ts"
import { METADATA_KEY } from "../src/directories.ts"

type Effect = "allow" | "deny" | "ask"

interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: Effect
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
  onAssert?: (input: any) => Promise<void> | void
}

interface RpcRegistration {
  readonly definition: any
  readonly handlers: Record<string, (input: any, context: any) => Promise<any>>
}

type RpcResult =
  | { readonly ok: true; readonly value: any }
  | { readonly ok: false; readonly error: { readonly type: string; readonly message: string; readonly data: unknown } }

const RPC_ID = "opencode.multi-root"
const RPC_ERROR_NAMES = ["failed", "invalid_path", "not_found", "primary_directory", "session_not_found"]

const bashRule: Rule = { action: "bash", resource: "*", effect: "deny" }
const customRule: Rule = { action: "external_directory", resource: "D:/custom/*", effect: "deny" }

function expectRpcError(result: RpcResult, type: string, message?: string | RegExp) {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.error.type).toBe(type)
  expect(result.error.data).toBeNull()
  if (typeof message === "string") expect(result.error.message).toContain(message)
  else if (message) expect(result.error.message).toMatch(message)
}

function stripLongPrefix(value: string): string {
  if (process.platform !== "win32") return value
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`
  if (value.startsWith("\\\\?\\")) return value.slice(4)
  return value
}

async function realPath(value: string): Promise<string> {
  return stripLongPrefix(await fs.realpath(value))
}

async function createHarness(options: HarnessOptions) {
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
  let onAssert = options.onAssert ?? (async () => {})

  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID !== state.id) throw new Error(`Session not found: ${sessionID}`)
        await new Promise((resolve) => setTimeout(resolve, 2))
        return structuredClone(state)
      },
      update: async (input: any) => {
        await new Promise((resolve) => setTimeout(resolve, 2))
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
        await onAssert(input)
      },
    },
    rpc: {
      register: async (definition: any, handlers: Record<string, (input: any, context: any) => Promise<any>>) => {
        rpcs.set(definition.id, { definition, handlers })
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    location: { directory: state.location.directory },
    options: {},
  }

  await (plugin as any).setup(ctx)

  let callCounter = 0
  return {
    state,
    hooks,
    tools,
    rpcs,
    updates,
    asserts,
    setAssert(fn: (input: any) => Promise<void> | void) {
      onAssert = fn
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
    async callTool(name: string, input: any) {
      const tool = tools.get(name)
      if (!tool) throw new Error(`Unknown tool: ${name}`)
      callCounter += 1
      return tool.execute(input, {
        sessionID: state.id,
        agent: "build",
        messageID: "msg_test",
        id: `call_${callCounter}`,
      })
    },
    async runHook(name: string) {
      const event = { sessionID: state.id, system: [] as Array<{ type: "text"; text: string }> }
      for (const callback of hooks.get(name) ?? []) await callback(event)
      return event
    },
  }
}

let root: string
let primary: string
let repoB: string
let repoC: string
let file: string
let alias: string | undefined

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "multi-root-plugin-")))
  primary = path.join(root, "primary")
  repoB = path.join(root, "repo-b")
  repoC = path.join(root, "repo-c")
  file = path.join(root, "plain.txt")
  await fs.mkdir(primary)
  await fs.mkdir(repoB)
  await fs.mkdir(repoC)
  await fs.writeFile(path.join(repoB, "index.ts"), "export {}\n")
  await fs.writeFile(file, "hello")
  const link = path.join(root, "repo-alias")
  try {
    await fs.symlink(repoB, link, process.platform === "win32" ? "junction" : "dir")
    alias = link
  } catch {
    alias = undefined
  }
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe("plugin registration", () => {
  test("registers context hooks and directory tools", async () => {
    const harness = await createHarness({ primary })
    expect(plugin.id).toBe("opencode.multi-root")
    expect([...harness.hooks.keys()].sort()).toEqual(["compaction", "context", "generate"])
    expect([...harness.tools.keys()].sort()).toEqual(["add_directory", "remove_directory"])
    const add = harness.tools.get("add_directory")
    expect(add.options).toEqual({ codemode: false, permission: "add_directory" })
    expect(add.description).toContain("explicitly asks")
    const remove = harness.tools.get("remove_directory")
    expect(remove.description).toContain("primary working directory cannot be removed")
  })
})

describe("add_directory", () => {
  test("adds a relative directory with grant rules, description, and preserved state", async () => {
    const harness = await createHarness({
      primary,
      metadata: { "other.plugin": { keep: true } },
      permissions: [bashRule, customRule],
    })

    const result = await harness.callTool("add_directory", { path: "../repo-b", description: "  Backend   service " })

    const expectedPath = path.resolve(primary, "../repo-b")
    const expectedReal = await realPath(repoB)
    expect(result.metadata).toEqual({ path: expectedPath, added: true, directories: [expectedPath] })
    expect(result.content).toContain(`Added additional directory ${expectedPath}`)
    expect(result.content).toContain("workdir")

    // Other metadata and unrelated permission rules are preserved.
    expect(harness.state.metadata?.["other.plugin"]).toEqual({ keep: true })
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([
      expectedPath === expectedReal
        ? { path: expectedPath, description: "Backend service" }
        : { path: expectedPath, realPath: expectedReal, description: "Backend service" },
    ])

    // Our grant rules are prepended, unrelated rules keep their order and precedence.
    const rules = harness.state.permissions ?? []
    expect(rules.slice(-2)).toEqual([bashRule, customRule])
    expect(rules).toContainEqual({
      action: "external_directory",
      resource: path.join(expectedPath, "*"),
      effect: "allow",
    })
    if (expectedReal.toLowerCase() !== expectedPath.toLowerCase()) {
      expect(rules).toContainEqual({
        action: "external_directory",
        resource: path.join(expectedReal, "*"),
        effect: "allow",
      })
    }

    // The permission prompt names the directory and offers to remember it.
    expect(harness.asserts).toHaveLength(1)
    expect(harness.asserts[0]).toMatchObject({
      sessionID: "ses_test",
      action: "add_directory",
      resources: [expectedPath],
      save: [expectedPath],
      metadata: { path: expectedPath, description: "Backend service" },
      source: { type: "tool", messageID: "msg_test" },
    })
    expect(harness.updates).toHaveLength(1)
  })

  test("is idempotent for an existing directory and updates a changed description", async () => {
    const harness = await createHarness({ primary })
    const target = path.resolve(primary, "../repo-c")

    await harness.callTool("add_directory", { path: "../repo-c" })
    expect(harness.asserts).toHaveLength(1)

    const again = await harness.callTool("add_directory", { path: target })
    expect(again.content).toContain("already an additional directory")
    expect(again.metadata).toMatchObject({ path: target, added: false })
    expect(harness.asserts).toHaveLength(1)
    expect(harness.updates).toHaveLength(1)

    const updated = await harness.callTool("add_directory", { path: target, description: "Tools" })
    expect(updated.content).toContain(`Updated the description for additional directory ${target}`)
    expect(harness.asserts).toHaveLength(2)
    expect(harness.asserts[1]).toMatchObject({
      action: "add_directory",
      resources: [target],
      metadata: { path: target, description: "Tools" },
    })
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([{ path: target, description: "Tools" }])
    expect(harness.state.metadata?.[METADATA_KEY]).toHaveLength(1)

    const cleared = await harness.callTool("add_directory", { path: target, description: "   " })
    expect(cleared.content).toContain("Updated the description")
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([{ path: target }])
  })

  test("rejects the primary directory and paths that resolve to it", async () => {
    const harness = await createHarness({ primary })
    const result = await harness.callTool("add_directory", { path: "." })
    expect(result.content).toContain("primary working directory")
    expect(result.metadata).toEqual({ path: primary, added: false })
    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(0)
    expect(harness.state.metadata).toBeUndefined()

    const direct = await harness.callTool("add_directory", { path: primary })
    expect(direct.content).toContain("primary working directory")
    expect(harness.updates).toHaveLength(0)
  })

  test("rejects missing paths, files and wildcards before asking for permission", async () => {
    const harness = await createHarness({ primary })
    await expect(harness.callTool("add_directory", { path: "../missing" })).rejects.toThrow("Directory not found")
    await expect(harness.callTool("add_directory", { path: "../plain.txt" })).rejects.toThrow("Not a directory")
    await expect(harness.callTool("add_directory", { path: "../repo-*" })).rejects.toThrow("wildcard")
    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(0)
    expect(harness.state.metadata).toBeUndefined()
  })

  test("does not change session state when permission is denied", async () => {
    const harness = await createHarness({
      primary,
      permissions: [],
      onAssert: () => {
        throw new Error("Permission denied: add_directory")
      },
    })
    await expect(harness.callTool("add_directory", { path: "../repo-b" })).rejects.toThrow("Permission denied")
    expect(harness.asserts).toHaveLength(1)
    expect(harness.updates).toHaveLength(0)
    expect(harness.state.metadata).toBeUndefined()
    expect(harness.state.permissions).toEqual([])
  })

  test("serializes concurrent additions without losing either directory", async () => {
    const harness = await createHarness({ primary })
    const [first, second] = await Promise.all([
      harness.callTool("add_directory", { path: "../repo-b" }),
      harness.callTool("add_directory", { path: "../repo-c" }),
    ])
    expect(first.metadata.added).toBe(true)
    expect(second.metadata.added).toBe(true)
    expect(harness.updates).toHaveLength(2)
    const stored = harness.state.metadata?.[METADATA_KEY] as Array<{ path: string }>
    expect(stored.map((entry) => entry.path).sort()).toEqual(
      [path.resolve(primary, "../repo-b"), path.resolve(primary, "../repo-c")].sort(),
    )
    const allowRules = (harness.state.permissions ?? []).filter(
      (rule) => rule.action === "external_directory" && rule.effect === "allow",
    )
    expect(allowRules.length).toBeGreaterThanOrEqual(2)
  })

  test("handles symlinked directories under both spellings", async () => {
    if (!alias) return
    const harness = await createHarness({ primary })
    const result = await harness.callTool("add_directory", { path: alias })
    expect(result.metadata).toMatchObject({ path: alias, added: true })
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual(
      path.resolve(alias) === (await realPath(alias))
        ? [{ path: alias }]
        : [{ path: alias, realPath: await realPath(alias) }],
    )
    const rules = harness.state.permissions ?? []
    expect(rules).toContainEqual({ action: "external_directory", resource: path.join(alias, "*"), effect: "allow" })
    expect(rules).toContainEqual({
      action: "external_directory",
      resource: path.join(await realPath(alias), "*"),
      effect: "allow",
    })

    // Adding the real target or the symlink again is recognized as the same root.
    const viaReal = await harness.callTool("add_directory", { path: repoB })
    expect(viaReal.content).toContain("already an additional directory")
    const viaAlias = await harness.callTool("add_directory", { path: alias })
    expect(viaAlias.content).toContain("already an additional directory")
    expect(harness.asserts).toHaveLength(1)
    expect(harness.updates).toHaveLength(1)

    // Removing by the real path removes the stored alias entry and its rules.
    const removed = await harness.callTool("remove_directory", { path: repoB })
    expect(removed.content).toContain(`Removed additional directory ${alias}`)
    expect(harness.state.metadata?.[METADATA_KEY]).toBeUndefined()
    expect(harness.state.permissions).toEqual([])
  })
})

describe("remove_directory", () => {
  test("removes one directory and its rules while preserving the rest", async () => {
    const harness = await createHarness({
      primary,
      metadata: { other: "keep" },
      permissions: [bashRule],
    })
    await harness.callTool("add_directory", { path: repoB })
    await harness.callTool("add_directory", { path: repoC })
    const assertsBeforeRemove = harness.asserts.length

    const removed = await harness.callTool("remove_directory", { path: repoB })
    expect(harness.asserts).toHaveLength(assertsBeforeRemove + 1)
    expect(harness.asserts.at(-1)).toMatchObject({
      sessionID: "ses_test",
      action: "remove_directory",
      resources: [repoB],
      save: [repoB],
      metadata: { path: repoB },
      source: { type: "tool", messageID: "msg_test" },
    })
    const realB = await realPath(repoB)
    expect(removed.content).toBe(`Removed additional directory ${repoB} from this session.`)
    expect(removed.metadata).toEqual({ path: repoB, directories: [repoC] })
    expect(harness.state.metadata).toEqual({ other: "keep", [METADATA_KEY]: [{ path: repoC }] })

    const rules = harness.state.permissions ?? []
    expect(rules).not.toContainEqual({
      action: "external_directory",
      resource: path.join(repoB, "*"),
      effect: "allow",
    })
    if (realB.toLowerCase() !== repoB.toLowerCase()) {
      expect(rules).not.toContainEqual({
        action: "external_directory",
        resource: path.join(realB, "*"),
        effect: "allow",
      })
    }
    expect(rules).toContainEqual({ action: "external_directory", resource: path.join(repoC, "*"), effect: "allow" })
    expect(rules.at(-1)).toEqual(bashRule)
  })

  test("removing the last directory drops the metadata key and leaves unrelated state", async () => {
    const harness = await createHarness({ primary, metadata: { other: "keep" } })
    await harness.callTool("add_directory", { path: repoB })
    const removed = await harness.callTool("remove_directory", { path: "../repo-b" })
    expect(removed.content).toContain(`Removed additional directory ${repoB}`)
    expect(harness.state.metadata).toEqual({ other: "keep" })
    expect(harness.state.permissions).toEqual([])
  })

  test("removes a directory that no longer exists on disk", async () => {
    const harness = await createHarness({ primary })
    await harness.callTool("add_directory", { path: "../repo-b" })
    await fs.rm(repoB, { recursive: true, force: true })
    try {
      const removed = await harness.callTool("remove_directory", { path: repoB })
      expect(removed.content).toContain(`Removed additional directory ${repoB}`)
      expect(harness.state.metadata?.[METADATA_KEY]).toBeUndefined()
    } finally {
      await fs.mkdir(repoB)
    }
  })

  test("does not change session state when removal is denied", async () => {
    const harness = await createHarness({ primary })
    await harness.callTool("add_directory", { path: repoB })
    const updatesBefore = harness.updates.length
    harness.setAssert(() => {
      throw new Error("Permission denied: remove_directory")
    })
    await expect(harness.callTool("remove_directory", { path: repoB })).rejects.toThrow("Permission denied")
    expect(harness.updates).toHaveLength(updatesBefore)
    expect(harness.state.metadata?.[METADATA_KEY]).toHaveLength(1)
    expect(harness.state.permissions?.some((rule) => rule.effect === "allow")).toBe(true)
  })

  test("rejects unknown paths and sessions without added directories", async () => {
    const empty = await createHarness({ primary })
    await expect(empty.callTool("remove_directory", { path: repoB })).rejects.toThrow("no additional directories")

    const harness = await createHarness({ primary })
    await harness.callTool("add_directory", { path: repoB })
    await expect(harness.callTool("remove_directory", { path: repoC })).rejects.toThrow("Additional directory not found")
    await expect(harness.callTool("remove_directory", { path: "../repo-*" })).rejects.toThrow("wildcard")
    expect(harness.state.metadata?.[METADATA_KEY]).toHaveLength(1)
  })
})

describe("context hooks", () => {
  test("inject the additional directory block into system prompts", async () => {
    const harness = await createHarness({ primary })
    await harness.callTool("add_directory", { path: "../repo-b", description: "Backend" })
    const updatesAfterAdd = harness.updates.length

    for (const hook of ["context", "compaction", "generate"]) {
      const event = await harness.runHook(hook)
      expect(event.system).toHaveLength(1)
      const text = event.system[0]!.text
      expect(event.system[0]!.type).toBe("text")
      expect(text).toContain("<additional_directories>")
      expect(text).toContain(`- ${repoB} - Backend`)
      expect(text).toContain(`primary working directory is ${primary}`)
      expect(text).toContain("absolute paths")
      expect(text).toContain("workdir")
    }
    // Existing permission rules already cover the directory, so hooks do not rewrite the session.
    expect(harness.updates).toHaveLength(updatesAfterAdd)
  })

  test("inject nothing for sessions without additional directories", async () => {
    const harness = await createHarness({ primary, metadata: { other: true }, permissions: [bashRule] })
    for (const hook of ["context", "compaction", "generate"]) {
      const event = await harness.runHook(hook)
      expect(event.system).toEqual([])
    }
    expect(harness.updates).toHaveLength(0)
  })

  test("self-heal missing permission rules for inherited or legacy metadata", async () => {
    const harness = await createHarness({
      primary,
      metadata: { [METADATA_KEY]: [repoB], other: "keep" },
      permissions: [bashRule],
    })

    const event = await harness.runHook("context")
    expect(event.system).toHaveLength(1)
    expect(event.system[0]!.text).toContain(`- ${repoB}`)
    expect(harness.state.metadata).toEqual({ [METADATA_KEY]: [repoB], other: "keep" })
    expect(harness.updates).toHaveLength(1)
    expect(harness.updates[0]).toEqual({
      sessionID: "ses_test",
      permissions: [
        { action: "external_directory", resource: path.join(repoB, "*"), effect: "allow" },
        bashRule,
      ],
    })

    await harness.runHook("context")
    await harness.runHook("compaction")
    expect(harness.updates).toHaveLength(1)
  })

  test("ignores malformed metadata and tolerate lookup failures", async () => {
    const malformed = await createHarness({ primary, metadata: { [METADATA_KEY]: [{ path: "*" }, 42] } })
    const event = await malformed.runHook("context")
    expect(event.system).toEqual([])
    expect(malformed.updates).toHaveLength(0)

    const missing = await createHarness({ primary })
    const failingCtx: any = {
      session: {
        get: async () => {
          throw new Error("not found")
        },
        update: async () => {},
        hook: async () => ({ dispose: async () => {} }),
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
      permission: { assert: async () => {} },
      rpc: {
        register: async () => ({ dispose: async () => {}, events: { emit: async () => {} } }),
      },
      location: { directory: primary },
      options: {},
    }
    const callbacks: Array<(event: any) => Promise<void>> = []
    failingCtx.session.hook = async (_name: string, callback: (event: any) => Promise<void>) => {
      callbacks.push(callback)
      return { dispose: async () => {} }
    }
    await (plugin as any).setup(failingCtx)
    const failedEvent = { sessionID: "ses_missing", system: [] as any[] }
    for (const callback of callbacks) await callback(failedEvent)
    expect(failedEvent.system).toEqual([])
  })
})

describe("RPC", () => {
  test("registers list, add and remove methods with declared errors", async () => {
    const harness = await createHarness({ primary })
    expect([...harness.rpcs.keys()]).toEqual([RPC_ID])
    const registration = harness.rpcs.get(RPC_ID)!
    expect(registration.definition.id).toBe(RPC_ID)
    expect(Object.keys(registration.definition.methods).sort()).toEqual(["add", "list", "remove"])
    expect(Object.keys(registration.definition.events)).toEqual([])
    expect(Object.keys(registration.handlers).sort()).toEqual(["add", "list", "remove"])
    for (const method of ["list", "add", "remove"]) {
      const definition = registration.definition.methods[method]
      expect(definition.input).toBeDefined()
      expect(definition.output).toBeDefined()
      expect(Object.keys(definition.errors).sort()).toEqual(RPC_ERROR_NAMES)
    }
    expect(Object.keys(registration.definition.methods.list.errors).sort()).toEqual(
      Object.keys(registration.definition.methods.add.errors).sort(),
    )
  })

  test("lists additional directories", async () => {
    const harness = await createHarness({ primary, metadata: { other: "keep" } })
    const empty = await harness.callRpc("list", { sessionID: harness.state.id })
    expect(empty).toEqual({ ok: true, value: { directories: [] } })
    expect(harness.updates).toHaveLength(0)
    expect(harness.asserts).toHaveLength(0)

    const added = await harness.callRpc("add", {
      sessionID: harness.state.id,
      path: "../repo-b",
      description: "Backend",
    })
    expect(added.ok).toBe(true)
    const real = await realPath(repoB)
    const expectedEntry =
      repoB === real ? { path: repoB, description: "Backend" } : { path: repoB, realPath: real, description: "Backend" }
    expect(added).toEqual({
      ok: true,
      value: { path: repoB, added: true, updated: false, directories: [expectedEntry] },
    })

    const listed = await harness.callRpc("list", { sessionID: harness.state.id })
    expect(listed).toEqual({ ok: true, value: { directories: [expectedEntry] } })
    expect(harness.asserts).toHaveLength(0)
  })

  test("adds a directory without permission confirmation and syncs metadata and permissions", async () => {
    const harness = await createHarness({
      primary,
      metadata: { "other.plugin": { keep: true } },
      permissions: [bashRule, customRule],
    })

    const result = await harness.callRpc("add", {
      sessionID: harness.state.id,
      path: "../repo-b",
      description: "  Backend   service ",
    })

    const real = await realPath(repoB)
    const expectedEntry =
      repoB === real
        ? { path: repoB, description: "Backend service" }
        : { path: repoB, realPath: real, description: "Backend service" }
    expect(result).toEqual({
      ok: true,
      value: { path: repoB, added: true, updated: false, directories: [expectedEntry] },
    })
    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(1)
    expect(harness.state.metadata?.["other.plugin"]).toEqual({ keep: true })
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([expectedEntry])

    const rules = harness.state.permissions ?? []
    expect(rules.slice(-2)).toEqual([bashRule, customRule])
    expect(rules).toContainEqual({
      action: "external_directory",
      resource: path.join(repoB, "*"),
      effect: "allow",
    })
    if (real.toLowerCase() !== repoB.toLowerCase()) {
      expect(rules).toContainEqual({
        action: "external_directory",
        resource: path.join(real, "*"),
        effect: "allow",
      })
    }
  })

  test("updates an existing directory's description and is idempotent", async () => {
    const harness = await createHarness({ primary })

    const first = await harness.callRpc("add", { sessionID: harness.state.id, path: "../repo-c" })
    expect(first).toEqual({
      ok: true,
      value: { path: repoC, added: true, updated: false, directories: [{ path: repoC }] },
    })
    expect(harness.updates).toHaveLength(1)

    const again = await harness.callRpc("add", { sessionID: harness.state.id, path: repoC })
    expect(again).toEqual({
      ok: true,
      value: { path: repoC, added: false, updated: false, directories: [{ path: repoC }] },
    })
    expect(harness.updates).toHaveLength(1)

    const updated = await harness.callRpc("add", {
      sessionID: harness.state.id,
      path: repoC,
      description: " Tools ",
    })
    expect(updated).toEqual({
      ok: true,
      value: { path: repoC, added: false, updated: true, directories: [{ path: repoC, description: "Tools" }] },
    })
    expect(harness.updates).toHaveLength(2)
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([{ path: repoC, description: "Tools" }])

    const cleared = await harness.callRpc("add", {
      sessionID: harness.state.id,
      path: repoC,
      description: "   ",
    })
    expect(cleared).toEqual({
      ok: true,
      value: { path: repoC, added: false, updated: true, directories: [{ path: repoC }] },
    })
    expect(harness.state.metadata?.[METADATA_KEY]).toEqual([{ path: repoC }])
    expect(harness.asserts).toHaveLength(0)
  })

  test("repairs missing permission rules when adding an existing directory", async () => {
    const harness = await createHarness({
      primary,
      metadata: { [METADATA_KEY]: [repoB] },
      permissions: [bashRule],
    })

    const result = await harness.callRpc("add", { sessionID: harness.state.id, path: repoB })
    expect(result).toEqual({
      ok: true,
      value: { path: repoB, added: false, updated: false, directories: [{ path: repoB }] },
    })
    expect(harness.updates).toEqual([
      {
        sessionID: "ses_test",
        permissions: [{ action: "external_directory", resource: path.join(repoB, "*"), effect: "allow" }, bashRule],
      },
    ])
    expect(harness.asserts).toHaveLength(0)
  })

  test("rejects the primary directory and invalid paths with declared errors", async () => {
    const harness = await createHarness({ primary })

    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: "." }),
      "primary_directory",
      "primary working directory",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: primary }),
      "primary_directory",
      "primary working directory",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: "../missing" }),
      "invalid_path",
      "Directory not found",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: "../plain.txt" }),
      "invalid_path",
      "Not a directory",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: "../repo-*" }),
      "invalid_path",
      "wildcard",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: harness.state.id, path: "  " }),
      "invalid_path",
      "must not be empty",
    )

    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(0)
    expect(harness.state.metadata).toBeUndefined()
  })

  test("returns session_not_found for unknown sessions", async () => {
    const harness = await createHarness({ primary })
    expectRpcError(
      await harness.callRpc("list", { sessionID: "ses_missing" }),
      "session_not_found",
      "ses_missing",
    )
    expectRpcError(
      await harness.callRpc("add", { sessionID: "ses_missing", path: repoB }),
      "session_not_found",
      "ses_missing",
    )
    expectRpcError(
      await harness.callRpc("remove", { sessionID: "ses_missing", path: repoB }),
      "session_not_found",
      "ses_missing",
    )
    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(0)
  })

  test("removes a directory without permission confirmation and cleans up", async () => {
    const harness = await createHarness({
      primary,
      metadata: { other: "keep" },
      permissions: [bashRule],
    })
    await harness.callRpc("add", { sessionID: harness.state.id, path: repoB })
    await harness.callRpc("add", { sessionID: harness.state.id, path: repoC })
    const updatesBeforeRemove = harness.updates.length

    const removed = await harness.callRpc("remove", { sessionID: harness.state.id, path: repoB })
    expect(removed).toEqual({ ok: true, value: { path: repoB, directories: [{ path: repoC }] } })
    expect(harness.asserts).toHaveLength(0)
    expect(harness.updates).toHaveLength(updatesBeforeRemove + 1)
    expect(harness.state.metadata).toEqual({ other: "keep", [METADATA_KEY]: [{ path: repoC }] })

    const realB = await realPath(repoB)
    const rules = harness.state.permissions ?? []
    expect(rules).not.toContainEqual({
      action: "external_directory",
      resource: path.join(repoB, "*"),
      effect: "allow",
    })
    if (realB.toLowerCase() !== repoB.toLowerCase()) {
      expect(rules).not.toContainEqual({
        action: "external_directory",
        resource: path.join(realB, "*"),
        effect: "allow",
      })
    }
    expect(rules).toContainEqual({ action: "external_directory", resource: path.join(repoC, "*"), effect: "allow" })
    expect(rules.at(-1)).toEqual(bashRule)

    const last = await harness.callRpc("remove", { sessionID: harness.state.id, path: "../repo-c" })
    expect(last).toEqual({ ok: true, value: { path: repoC, directories: [] } })
    expect(harness.state.metadata).toEqual({ other: "keep" })
    expect(harness.state.permissions).toEqual([bashRule])
  })

  test("remove reports not_found and invalid_path errors", async () => {
    const empty = await createHarness({ primary })
    expectRpcError(
      await empty.callRpc("remove", { sessionID: empty.state.id, path: repoB }),
      "not_found",
      "no additional directories",
    )

    const harness = await createHarness({ primary })
    await harness.callRpc("add", { sessionID: harness.state.id, path: repoB })
    const updatesBefore = harness.updates.length
    expectRpcError(
      await harness.callRpc("remove", { sessionID: harness.state.id, path: repoC }),
      "not_found",
      "Additional directory not found",
    )
    expectRpcError(
      await harness.callRpc("remove", { sessionID: harness.state.id, path: "../repo-*" }),
      "invalid_path",
      "wildcard",
    )
    expect(harness.state.metadata?.[METADATA_KEY]).toHaveLength(1)
    expect(harness.updates).toHaveLength(updatesBefore)
    expect(harness.asserts).toHaveLength(0)
  })

  test("removes a stored directory that no longer exists on disk", async () => {
    const harness = await createHarness({ primary })
    await harness.callRpc("add", { sessionID: harness.state.id, path: "../repo-b" })
    await fs.rm(repoB, { recursive: true, force: true })
    try {
      const removed = await harness.callRpc("remove", { sessionID: harness.state.id, path: repoB })
      expect(removed).toEqual({ ok: true, value: { path: repoB, directories: [] } })
      expect(harness.state.metadata?.[METADATA_KEY]).toBeUndefined()
    } finally {
      await fs.mkdir(repoB)
    }
  })

  test("serializes concurrent RPC additions without losing either directory", async () => {
    const harness = await createHarness({ primary })
    const [first, second] = await Promise.all([
      harness.callRpc("add", { sessionID: harness.state.id, path: repoB }),
      harness.callRpc("add", { sessionID: harness.state.id, path: repoC }),
    ])
    expect(first.ok && first.value.added).toBe(true)
    expect(second.ok && second.value.added).toBe(true)
    expect(harness.updates).toHaveLength(2)
    const stored = harness.state.metadata?.[METADATA_KEY] as Array<{ path: string }>
    expect(stored.map((entry) => entry.path).sort()).toEqual([repoB, repoC].sort())
    expect(harness.asserts).toHaveLength(0)
  })

  test("handles symlinked directories via RPC", async () => {
    if (!alias) return
    const harness = await createHarness({ primary })

    const added = await harness.callRpc("add", { sessionID: harness.state.id, path: alias })
    expect(added.ok).toBe(true)
    const viaReal = await harness.callRpc("add", { sessionID: harness.state.id, path: repoB })
    expect(viaReal).toMatchObject({ ok: true, value: { path: alias, added: false, updated: false } })
    expect(harness.updates).toHaveLength(1)

    const removed = await harness.callRpc("remove", { sessionID: harness.state.id, path: repoB })
    expect(removed).toEqual({ ok: true, value: { path: alias, directories: [] } })
    expect(harness.updates).toHaveLength(2)
    expect(harness.asserts).toHaveLength(0)
  })

  test("RPC changes are visible to context hooks and tools", async () => {
    const harness = await createHarness({ primary })
    const added = await harness.callRpc("add", {
      sessionID: harness.state.id,
      path: repoB,
      description: "Backend",
    })
    expect(added.ok).toBe(true)

    const event = await harness.runHook("context")
    expect(event.system[0]!.text).toContain(`- ${repoB} - Backend`)
    expect(harness.updates).toHaveLength(1)

    const again = await harness.callTool("add_directory", { path: repoB, description: "Backend" })
    expect(again.content).toContain("already an additional directory")
    expect(harness.asserts).toHaveLength(0)

    const removed = await harness.callTool("remove_directory", { path: repoB })
    expect(removed.content).toContain(`Removed additional directory ${repoB}`)
    expect(harness.asserts).toHaveLength(1)
    expect(harness.asserts[0]).toMatchObject({
      action: "remove_directory",
      resources: [repoB],
      source: { type: "tool", messageID: "msg_test" },
    })
    expect(harness.state.metadata?.[METADATA_KEY]).toBeUndefined()
  })
})
