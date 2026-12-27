import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const root = path.join(import.meta.dir, "..")
const guiDir = path.join(root, "gui")
const initSource = readFileSync(path.join(guiDir, "init.js"), "utf8")

interface UiNode {
  type: string
  props: Record<string, any>
  children: UiNode[]
}

type LocaleId = "zh" | "en"

const catalogs: Record<LocaleId, Record<string, string>> = {
  zh: JSON.parse(readFileSync(path.join(guiDir, "locales/zh.json"), "utf8")),
  en: JSON.parse(readFileSync(path.join(guiDir, "locales/en.json"), "utf8")),
}

const RPC_ID = "opencode.multi-root"
const repoB = "D:\\work\\repo-b"
const repoC = "D:\\work\\repo-c"

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value)
}

function rpcOk(output: unknown) {
  return {
    ok: true,
    status: 200,
    json: { output },
    text: JSON.stringify({ output }),
    error: undefined,
  }
}

function rpcError(type: string, message: string) {
  const body = { _tag: "RpcError", type, message, data: null }
  return {
    ok: false,
    status: 400,
    json: body,
    text: JSON.stringify(body),
    error: undefined,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: any) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createSignal() {
  let version = 0
  const listeners: Array<(...args: any[]) => void> = []
  return {
    Connect(callback: (...args: any[]) => void) {
      listeners.push(callback)
      return { Connected: true, Disconnect() {} }
    },
    Once() {
      return { Connected: true, Disconnect() {} }
    },
    Wait: async () => undefined,
    Fire(...args: any[]) {
      version += 1
      for (const listener of listeners.slice()) listener(...args)
    },
    Version: () => version,
  }
}

function createEditor(initial = "") {
  let text = initial
  let version = 0
  let focused = false
  return {
    Text: () => text,
    SetText(value: string) {
      text = value
      version += 1
    },
    Version: () => version,
    Focus() {
      focused = true
    },
    Blur() {
      focused = false
    },
    Focused: () => focused,
    SelectAll() {},
    Changed: createSignal(),
    Submitted: createSignal(),
    FocusChanged: createSignal(),
    KeyPressed: createSignal(),
  }
}

function createUi() {
  const node = (type: string, props?: Record<string, any>, children?: UiNode[]): UiNode => ({
    type,
    props: props || {},
    children: children || [],
  })
  return {
    row: (props?: Record<string, any>, children?: UiNode[]) => node("row", props, children),
    col: (props?: Record<string, any>, children?: UiNode[]) => node("col", props, children),
    frame: (props?: Record<string, any>, children?: UiNode[]) => node("frame", props, children),
    box: (props?: Record<string, any>, children?: UiNode[]) => node("box", props, children),
    text: (content: string, props?: Record<string, any>) =>
      node("text", { content, ...(props || {}) }),
    icon: (name: string, props?: Record<string, any>) => node("icon", { name, ...(props || {}) }),
    spacer: (props?: Record<string, any>) => node("spacer", props),
    divider: (props?: Record<string, any>) => node("divider", props),
    loader: (props?: Record<string, any>) => node("loader", props),
    button: (props?: Record<string, any>) => node("button", props),
    iconButton: (props?: Record<string, any>) => node("iconButton", props),
    badge: (props?: Record<string, any>) => node("badge", props),
    field: (props?: Record<string, any>) => node("field", props),
  }
}

const view = {
  dark: false,
  reducedMotion: false,
  Memo(_key: string, _version: unknown, build: () => UiNode | null) {
    return build()
  },
  Handler(callback: any) {
    return callback
  },
}

function walk(node: UiNode | null | undefined, visit: (node: UiNode) => void) {
  if (!node || typeof node !== "object") return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

function findNode(rootNode: UiNode | null | undefined, predicate: (node: UiNode) => boolean): UiNode | null {
  let found: UiNode | null = null
  walk(rootNode, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}

function findNodes(rootNode: UiNode | null | undefined, predicate: (node: UiNode) => boolean) {
  const nodes: UiNode[] = []
  walk(rootNode, (node) => {
    if (predicate(node)) nodes.push(node)
  })
  return nodes
}

function byKey(rootNode: UiNode | null | undefined, key: string) {
  return findNode(rootNode, (node) => node.props.key === key)
}

function allText(rootNode: UiNode | null | undefined) {
  const parts: string[] = []
  walk(rootNode, (node) => {
    if (node.type === "text" && typeof node.props.content === "string") parts.push(node.props.content)
  })
  return parts.join("\n")
}

function projectCard(rootNode: UiNode | null | undefined, projectID: string) {
  return byKey(rootNode, `project:${projectID}`)
}

function dirNode(card: UiNode | null | undefined, index: number) {
  return byKey(card, `dir:${index}`)
}

function shopProject() {
  return {
    id: "p1",
    name: "Shop",
    directories: [
      { path: repoB, description: "Backend" },
      { path: repoC },
    ],
  }
}

function docsProject() {
  return { id: "p2", name: "Docs", directories: [] }
}

function createFixture(options: { locale?: LocaleId; session?: any } = {}) {
  const locale = options.locale ?? "zh"
  const defaultSession = { id: "ses_gui", serverId: "local", directory: "D:\\work\\primary" }
  const sessions: any[] =
    options.session === undefined ? [defaultSession] : options.session === null ? [] : [options.session]

  const calls: Array<{ rpcId: string; method: string; input: any; options: any }> = []
  const pickerCalls: any[] = []
  let pickerResult: string | null = null
  let pickerError: Error | null = null
  let rpcHandler: (method: string, input: any, options: any) => any = (method) => {
    if (method === "state") return rpcOk({ projects: [], currentProjectID: null })
    throw new Error(`Unexpected RPC method: ${method}`)
  }

  const RoutedChanged = createSignal()
  const Disposing = createSignal()

  const I18n = {
    T(key: string, args?: Record<string, any>) {
      const catalog = catalogs[locale]
      const template = Object.prototype.hasOwnProperty.call(catalog, key)
        ? catalog[key]
        : Object.prototype.hasOwnProperty.call(catalogs.en, key)
          ? catalogs.en[key]
          : undefined
      if (template === undefined) throw new Error(`Missing i18n key: ${key}`)
      if (!args) return template
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        args[name] === undefined ? "" : String(args[name]),
      )
    },
    Locale: () => ({ id: locale, tag: locale, name: locale, direction: "ltr" }),
    Changed: createSignal(),
  }

  const Sessions = {
    Get(id: string) {
      return sessions.find((session) => session.id === id) ?? null
    },
    Routed: () => sessions[0] ?? null,
    RoutedChanged,
  }

  const Server = {
    RpcAsync(rpcId: string, method: string, input: any, rpcOptions: any) {
      calls.push({
        rpcId,
        method,
        input: clone(input),
        options: clone(rpcOptions),
      })
      try {
        return Promise.resolve(rpcHandler(method, input, rpcOptions))
      } catch (error) {
        return Promise.reject(error)
      }
    },
  }

  const toggledPanels: string[] = []
  const Layout = {
    TogglePanel(panelId: string) {
      toggledPanels.push(panelId)
    },
  }

  const Workspace = {
    async PickDirectoryAsync(opts?: any) {
      pickerCalls.push(clone(opts))
      if (pickerError) throw pickerError
      return pickerResult
    },
  }

  const pendingTasks: Promise<unknown>[] = []
  const task = {
    spawn(fn: (...args: any[]) => any, ...args: any[]) {
      const promise = Promise.resolve().then(() => fn(...args))
      pendingTasks.push(promise.catch(() => undefined))
      return { cancel() {} }
    },
    defer(fn: (...args: any[]) => any, ...args: any[]) {
      return task.spawn(fn, ...args)
    },
    delay(seconds: number, fn: (...args: any[]) => any, ...args: any[]) {
      const promise = new Promise((resolve) => {
        setTimeout(() => {
          try {
            resolve(fn(...args))
          } catch {
            resolve(undefined)
          }
        }, Math.max(0, seconds * 1000))
      })
      pendingTasks.push(promise)
      return { cancel() {} }
    },
    wait: async () => 0,
    cancel() {},
  }

  async function tick() {
    for (let round = 0; round < 8; round += 1) {
      await Promise.resolve()
    }
  }

  async function flush() {
    for (let round = 0; round < 100; round += 1) {
      if (pendingTasks.length === 0) {
        await Promise.resolve()
        if (pendingTasks.length === 0) return
      }
      const batch = pendingTasks.splice(0)
      await Promise.all(batch.map((item) => Promise.resolve(item).catch(() => undefined)))
    }
  }

  let editor: ReturnType<typeof createEditor> | null = null
  const panels = new Map<string, any>()
  const commands = new Map<string, any>()
  const registeredSlots = new Map<string, any>()
  const registeredPopovers = new Map<string, any>()
  const requestedServices: string[] = []
  const services: Record<string, any> = {
    I18n,
    Sessions,
    Server,
    Workspace,
    Layout,
  }
  const ctx = {
    CreateSignal: () => createSignal(),
    CreateEditor(initial?: string) {
      editor = createEditor(initial)
      return editor
    },
    Disposing,
    GetService(name: string) {
      requestedServices.push(name)
      if (!(name in services)) throw new Error(`Unknown service: ${name}`)
      return services[name]
    },
    AddPanel(spec: any) {
      panels.set(spec.id, spec)
      return { Refresh() {} }
    },
    AddCommand(spec: any) {
      commands.set(spec.id, spec)
      return { Refresh() {} }
    },
    AddSlot(spec: any) {
      registeredSlots.set(spec.id, spec)
      return { Refresh() {} }
    },
    AddPopover(spec: any) {
      registeredPopovers.set(spec.id, spec)
      return { Refresh() {} }
    },
  }

  const ui = createUi()
  const module = { exports: {} as any }
  const fakeRequire = (id: string) => {
    if (id === "@opencode/plugin") {
      return { defineWindow: (setup: (context: any) => void) => ({ kind: "window", setup }) }
    }
    if (id === "@opencode/ui") return ui
    throw new Error(`Unexpected require: ${id}`)
  }
  const factory = new Function("require", "module", "exports", "task", initSource)
  factory(fakeRequire, module, module.exports, task)
  module.exports.setup(ctx)

  function panelProps(overrides: Record<string, any> = {}) {
    const sessionId = overrides.sessionId !== undefined ? overrides.sessionId : sessions[0]?.id
    const sessionDirectory =
      overrides.directory !== undefined
        ? overrides.directory
        : sessions.find((session) => session.id === sessionId)?.directory ?? sessions[0]?.directory ?? ""
    return {
      sessionId,
      directory: sessionDirectory,
      active: true,
      placement: "side",
      width: 380,
      height: 600,
      ...overrides,
    }
  }

  function renderPanel(overrides: Record<string, any> = {}) {
    const panel = panels.get("projects")
    if (!panel) throw new Error("projects panel not registered")
    return panel.render(view, panelProps(overrides)) as UiNode | null
  }

  function focusPanel(overrides: Record<string, any> = {}) {
    const panel = panels.get("projects")
    if (!panel) throw new Error("projects panel not registered")
    if (typeof panel.onFocus === "function") panel.onFocus(panelProps(overrides))
  }

  function invokeCommand(id: string) {
    const command = commands.get(id)
    if (!command) throw new Error(`Unknown command: ${id}`)
    return command.run()
  }

  return {
    ctx,
    panels,
    commands,
    registeredSlots,
    registeredPopovers,
    requestedServices,
    toggledPanels,
    calls,
    pickerCalls,
    renderPanel,
    focusPanel,
    invokeCommand,
    tick,
    flush,
    RoutedChanged,
    Disposing,
    get editor() {
      return editor
    },
    callsFor(method: string) {
      return calls.filter((call) => call.method === method)
    },
    setRpc(handler: (method: string, input: any, options: any) => any) {
      rpcHandler = handler
    },
    setPicker(value: string | null) {
      pickerResult = value
      pickerError = null
    },
    setPickerError(error: Error) {
      pickerError = error
    },
    setSession(next: any) {
      sessions.splice(0, sessions.length, ...(next === null ? [] : [next]))
    },
    addSession(session: any) {
      sessions.push(session)
    },
    routeTo(next: any) {
      sessions.splice(0, sessions.length, ...(next === null ? [] : [next]))
      RoutedChanged.Fire(next)
    },
  }
}

async function mountPanel(fixture: ReturnType<typeof createFixture>, overrides: Record<string, any> = {}) {
  fixture.renderPanel(overrides)
  await fixture.flush()
  return fixture.renderPanel(overrides)!
}

const REQUIRED_LOCALE_KEYS = [
  "panel.title",
  "panel.description",
  "command.open",
  "command.description",
  "refresh",
  "newProject",
  "projectNameLabel",
  "projectNamePlaceholder",
  "create",
  "rename",
  "deleteProject",
  "confirmDelete.body",
  "confirm.delete",
  "currentBadge",
  "session.current",
  "session.using",
  "session.injectedBadge",
  "session.noMatchBadge",
  "session.unmatched.title",
  "session.unmatched.hint",
  "directoryCount",
  "loading",
  "retry",
  "empty.title",
  "empty.hint",
  "directoryEmpty",
  "directoryEmpty.hint",
  "addDirectory",
  "pick.title",
  "noDescription",
  "descriptionLabel",
  "descriptionPlaceholder",
  "editDescription",
  "removeDirectory",
  "confirmRemove.body",
  "confirm.remove",
  "cancel",
  "save",
  "error.noSession",
  "error.invalidResponse",
  "error.requestFailed",
  "error.serverUnreachable",
  "error.pickFailed",
  "error.invalidName",
  "error.duplicateName",
  "error.directoryInUse",
  "error.projectNotFound",
  "error.notFound",
  "error.loadTitle",
]

describe("GUI manifest, exports and locales", () => {
  test("package exports the GUI manifest and the manifest requests server-write", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(pkg.files).toContain("gui")

    const toml = readFileSync(path.join(guiDir, "plugin.toml"), "utf8")
    const id = /^id\s*=\s*"([^"]+)"/m.exec(toml)?.[1]
    expect(id).toMatch(/^[a-z][a-z0-9-]{0,63}$/)
    expect(toml).toContain('version = "0.2.0"')
    expect(toml).toContain('entry = "init.js"')
    expect(toml).toContain('contract = "1.22"')
    expect(toml).toMatch(/^capabilities\s*=\s*\["server-write"\]/m)
    expect(initSource).not.toMatch(/^\s*(import|export)\s/m)
    expect(initSource).not.toContain("session.header")
    expect(initSource).not.toContain("AddPopover")
    expect(initSource).not.toContain("session-header-anchor")
  })

  test("Chinese and English catalogs have the same keys and placeholders", () => {
    expect(Object.keys(catalogs.zh).sort()).toEqual(Object.keys(catalogs.en).sort())
    for (const key of REQUIRED_LOCALE_KEYS) {
      expect(typeof catalogs.zh[key]).toBe("string")
      expect(catalogs.zh[key]!.length).toBeGreaterThan(0)
      expect(catalogs.en[key]!.length).toBeGreaterThan(0)
    }
    for (const key of Object.keys(catalogs.zh)) {
      const zh = catalogs.zh[key]!
      const en = catalogs.en[key]!
      expect(typeof zh).toBe("string")
      expect(typeof en).toBe("string")
      expect(zh.length).toBeGreaterThan(0)
      expect(en.length).toBeGreaterThan(0)
      const placeholders = (value: string) => (value.match(/\{\{\w+\}\}/g) || []).sort()
      expect(placeholders(zh)).toEqual(placeholders(en))
    }
  })
})

describe("GUI panel registration", () => {
  test("registers a side panel and command without header slots or popovers", () => {
    const fixture = createFixture()
    expect(fixture.panels.has("projects")).toBe(true)
    expect(fixture.registeredSlots.size).toBe(0)
    expect(fixture.registeredPopovers.size).toBe(0)
    expect(fixture.requestedServices).not.toContain("Popover")

    const panel = fixture.panels.get("projects")
    expect(panel.id).toBe("projects")
    expect(panel.title).toBe("项目目录")
    expect(panel.description).toBe(catalogs.zh["panel.description"])
    expect(panel.icon).toBe("folder")
    expect(panel.width).toBe(380)
    expect(panel.order).toBe(33)
    expect(panel.mobile).toEqual({ title: "项目目录", order: 33, kind: "drawer", icon: "folder" })
    expect(typeof panel.render).toBe("function")
    expect(typeof panel.onFocus).toBe("function")

    const command = fixture.commands.get("open")
    expect(command).toBeDefined()
    expect(command.requiresSession).toBe(true)
    expect(command.title).toBe(catalogs.zh["command.open"])
    expect(command.description).toBe(catalogs.zh["command.description"])
    fixture.invokeCommand("open")
    expect(fixture.toggledPanels).toEqual(["projects"])
  })

  test("localizes panel and command titles in English", () => {
    const fixture = createFixture({ locale: "en" })
    expect(fixture.panels.get("projects").title).toBe("Project directories")
    expect(fixture.commands.get("open").title).toBe(catalogs.en["command.open"])
  })
})

describe("GUI panel state and projects", () => {
  test("loads the state with session scope and renders projects, notes and current badge", async () => {
    const fixture = createFixture()
    const pending = deferred<any>()
    fixture.setRpc((method) => {
      if (method === "state") return pending.promise
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    const initial = fixture.renderPanel()!
    expect(allText(initial)).toContain("正在加载项目…")
    await fixture.tick()
    expect(fixture.calls).toEqual([
      {
        rpcId: RPC_ID,
        method: "state",
        input: { sessionID: "ses_gui" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    expect(allText(fixture.renderPanel())).toContain("正在加载项目…")

    pending.resolve(rpcOk({ projects: [shopProject(), docsProject()], currentProjectID: "p1" }))
    await fixture.flush()

    const root = fixture.renderPanel()!
    const text = allText(root)
    expect(text).not.toContain("正在加载项目…")
    expect(text).toContain("当前会话自动使用项目：Shop")
    expect(text).toContain("Shop")
    expect(text).toContain("Docs")
    expect(text).toContain(repoB)
    expect(text).toContain("Backend")
    expect(text).toContain(repoC)
    expect(text).toContain("无备注")
    expect(text).toContain("当前会话")
    expect(byKey(root, "session-status")).not.toBeNull()
    const currentBadge = byKey(projectCard(root, "p1"), "current-badge")
    expect(currentBadge).not.toBeNull()
    expect(currentBadge!.type).toBe("badge")
    expect(currentBadge!.props.text).toBe("当前")
    expect(currentBadge!.props.variant).toBe("accent")
    expect(byKey(projectCard(root, "p1"), "project-avatar")).not.toBeNull()
    expect(byKey(projectCard(root, "p2"), "project-avatar")).not.toBeNull()
    expect(allText(projectCard(root, "p1"))).toContain("2 个目录")
    expect(allText(projectCard(root, "p2"))).toContain("0 个目录")
    expect(byKey(projectCard(root, "p2"), "current-badge")).toBeNull()

    expect(byKey(root, "refresh")).not.toBeNull()
    expect(byKey(root, "new-project")).not.toBeNull()
    const cards = findNodes(root, (node) => typeof node.props.key === "string" && node.props.key.startsWith("project:"))
    expect(cards).toHaveLength(2)
    expect(findNodes(root, (node) => node.props.key === "rename-project")).toHaveLength(2)
    expect(findNodes(root, (node) => node.props.key === "delete-project")).toHaveLength(2)
    expect(findNodes(root, (node) => node.props.key === "edit-note")).toHaveLength(2)
    expect(findNodes(root, (node) => node.props.key === "remove-directory")).toHaveLength(2)
    const editButton = byKey(projectCard(root, "p1"), "edit-note")!
    expect(editButton.props.label).toBe("编辑备注")
    expect(editButton.props.help).toBe("编辑备注")
    expect(editButton.props.size).toBe("small")
    const removeButton = byKey(projectCard(root, "p1"), "remove-directory")!
    expect(removeButton.props.label).toBe("移除")
  })

  test("shows the empty state and unmatched session hint", async () => {
    const fixture = createFixture()
    fixture.setRpc(() => rpcOk({ projects: [], currentProjectID: null }))
    const root = await mountPanel(fixture)
    const text = allText(root)
    expect(text).toContain("还没有项目")
    expect(text).toContain(catalogs.zh["empty.hint"]!)
    expect(text).toContain("当前会话未归属任何项目")
    expect(text).toContain("D:\\work\\primary")
    expect(byKey(root, "new-project")).not.toBeNull()
    expect(byKey(root, "add-directory")).toBeNull()
    expect(findNodes(root, (node) => node.props.key === "project-list")).toHaveLength(1)
    expect(byKey(root, "session-directory")).not.toBeNull()
    const emptyCreate = byKey(root, "empty-new-project")
    expect(emptyCreate).not.toBeNull()
    expect(emptyCreate!.props.text).toBe("新建项目")
    emptyCreate!.props.onPress()
    await fixture.flush()
    expect(byKey(fixture.renderPanel(), "new-project-form")).not.toBeNull()
  })

  test("creates a project and handles duplicate and invalid name errors", async () => {
    const fixture = createFixture()
    const createdProject = { id: "p3", name: "New Shop", directories: [] }
    let failType: string | null = null
    fixture.setRpc((method, input) => {
      if (method === "state") return rpcOk({ projects: [], currentProjectID: null })
      if (method === "createProject") {
        if (failType === "duplicate_name") return rpcError("duplicate_name", 'A project named "New Shop" already exists.')
        if (failType === "invalid_name") return rpcError("invalid_name", "Project name must not be empty.")
        return rpcOk({ project: createdProject, projects: [createdProject], currentProjectID: null })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    byKey(root, "new-project")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    const form = byKey(root, "new-project-form")
    expect(form).not.toBeNull()
    expect(fixture.editor!.Text()).toBe("")
    expect(fixture.editor!.Focused()).toBe(true)
    const field = byKey(form, "new-project-field")!
    expect(field.type).toBe("field")
    expect(field.props.editor).toBe(fixture.editor)

    field.props.onSubmit({ text: "New Shop" })
    await fixture.flush()
    expect(fixture.callsFor("createProject")).toEqual([
      {
        rpcId: RPC_ID,
        method: "createProject",
        input: { sessionID: "ses_gui", name: "New Shop" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPanel()!
    expect(byKey(root, "new-project-form")).toBeNull()
    expect(allText(root)).toContain("New Shop")

    failType = "duplicate_name"
    byKey(root, "new-project")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    fixture.editor!.SetText("New Shop")
    byKey(root, "new-project-field")!.props.onSubmit({ text: "New Shop" })
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain(catalogs.zh["error.duplicateName"]!)
    expect(byKey(root, "action-error")).not.toBeNull()
    expect(byKey(root, "new-project-form")).not.toBeNull()
    expect(fixture.editor!.Text()).toBe("New Shop")

    failType = "invalid_name"
    byKey(root, "new-project-create")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain(catalogs.zh["error.invalidName"]!)
    expect(byKey(root, "new-project-form")).not.toBeNull()

    byKey(root, "new-project-cancel")!.props.onPress()
    await fixture.flush()
    expect(byKey(fixture.renderPanel(), "new-project-form")).toBeNull()
    expect(fixture.callsFor("createProject").every((call) => call.input.sessionID === "ses_gui")).toBe(true)
  })

  test("renames a project and reports missing-project failures", async () => {
    const fixture = createFixture()
    const shop = shopProject()
    const docs = docsProject()
    let fail = false
    fixture.setRpc((method, input) => {
      if (method === "state") return rpcOk({ projects: [shop, docs], currentProjectID: "p1" })
      if (method === "renameProject") {
        if (fail) return rpcError("project_not_found", "Project not found: p1")
        return rpcOk({
          project: { ...shop, name: input.name },
          projects: [{ ...shop, name: input.name }, docs],
          currentProjectID: "p1",
        })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    byKey(projectCard(root, "p1"), "rename-project")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(fixture.editor!.Text()).toBe("Shop")
    expect(fixture.editor!.Focused()).toBe(true)
    const field = byKey(projectCard(root, "p1"), "rename-field")!
    expect(field).not.toBeNull()

    fixture.editor!.SetText("Shop 2")
    field.props.onSubmit({ text: "Shop 2" })
    await fixture.flush()
    expect(fixture.callsFor("renameProject")).toEqual([
      {
        rpcId: RPC_ID,
        method: "renameProject",
        input: { sessionID: "ses_gui", projectID: "p1", name: "Shop 2" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPanel()!
    expect(allText(root)).toContain("Shop 2")

    fail = true
    byKey(projectCard(root, "p1"), "rename-project")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    byKey(projectCard(root, "p1"), "rename-field")!.props.onSubmit({ text: "Oops" })
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain(catalogs.zh["error.projectNotFound"]!)
    expect(byKey(projectCard(root, "p1"), "rename-field")).not.toBeNull()
  })

  test("deletes a project after inline confirmation", async () => {
    const fixture = createFixture()
    const shop = shopProject()
    const docs = docsProject()
    fixture.setRpc((method) => {
      if (method === "state") return rpcOk({ projects: [shop, docs], currentProjectID: "p1" })
      if (method === "deleteProject") return rpcOk({ projects: [docs], currentProjectID: null })
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    byKey(projectCard(root, "p1"), "delete-project")!.props.onPress()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain("删除项目“Shop”")
    const confirm = byKey(projectCard(root, "p1"), "confirm-delete")!
    expect(confirm).not.toBeNull()
    expect(confirm.props.variant).toBe("danger")
    byKey(projectCard(root, "p1"), "delete-cancel")!.props.onPress()
    root = fixture.renderPanel()!
    expect(byKey(projectCard(root, "p1"), "confirm-delete")).toBeNull()
    expect(fixture.callsFor("deleteProject")).toHaveLength(0)

    byKey(projectCard(root, "p1"), "delete-project")!.props.onPress()
    root = fixture.renderPanel()!
    byKey(projectCard(root, "p1"), "confirm-delete")!.props.onPress()
    await fixture.flush()
    expect(fixture.callsFor("deleteProject")).toEqual([
      {
        rpcId: RPC_ID,
        method: "deleteProject",
        input: { sessionID: "ses_gui", projectID: "p1" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPanel()!
    expect(projectCard(root, "p1")).toBeNull()
    expect(projectCard(root, "p2")).not.toBeNull()
    expect(allText(root)).toContain("Docs")
  })

  test("adds a picked directory, cancels silently, and reports picker failures", async () => {
    const fixture = createFixture()
    const shop = shopProject()
    const updated = {
      ...shop,
      directories: [...shop.directories, { path: "D:\\work\\repo-d", description: "Added" }],
    }
    fixture.setRpc((method, input) => {
      if (method === "state") return rpcOk({ projects: [shop], currentProjectID: "p1" })
      if (method === "addDirectory") {
        return rpcOk({
          path: input.path,
          added: true,
          updated: false,
          project: updated,
          projects: [updated],
          currentProjectID: "p1",
        })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    fixture.setPicker("D:\\work\\repo-d")
    let root = await mountPanel(fixture)

    byKey(projectCard(root, "p1"), "add-directory")!.props.onPress()
    await fixture.flush()
    expect(fixture.pickerCalls).toEqual([{ title: "选择要添加的目录" }])
    expect(fixture.callsFor("addDirectory")).toEqual([
      {
        rpcId: RPC_ID,
        method: "addDirectory",
        input: { sessionID: "ses_gui", projectID: "p1", path: "D:\\work\\repo-d" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPanel()!
    expect(allText(projectCard(root, "p1"))).toContain("D:\\work\\repo-d")
    expect(allText(projectCard(root, "p1"))).toContain("Added")

    fixture.setPicker(null)
    byKey(projectCard(root, "p1"), "add-directory")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(fixture.pickerCalls).toHaveLength(2)
    expect(fixture.callsFor("addDirectory")).toHaveLength(1)
    expect(byKey(root, "action-error")).toBeNull()
    expect(byKey(projectCard(root, "p1"), "add-directory")!.props.disabled).toBe(false)

    fixture.setPickerError(new Error("picker crashed"))
    byKey(projectCard(root, "p1"), "add-directory")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain("picker crashed")
    expect(byKey(root, "action-error")).not.toBeNull()
    expect(fixture.callsFor("addDirectory")).toHaveLength(1)
  })

  test("edits and clears a directory note", async () => {
    const fixture = createFixture()
    const shop = shopProject()
    let current = shop
    fixture.setRpc((method, input) => {
      if (method === "state") return rpcOk({ projects: [current], currentProjectID: "p1" })
      if (method === "addDirectory") {
        const directories = current.directories.map((entry) =>
          entry.path === input.path
            ? { ...entry, ...(input.description ? { description: input.description } : { description: undefined }) }
            : entry,
        )
        current = { ...current, directories }
        return rpcOk({
          path: input.path,
          added: false,
          updated: true,
          project: current,
          projects: [current],
          currentProjectID: "p1",
        })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    let row = dirNode(projectCard(root, "p1"), 0)!
    byKey(row, "edit-note")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    row = dirNode(projectCard(root, "p1"), 0)!
    expect(fixture.editor!.Text()).toBe("Backend")
    const field = byKey(row, "note-field")!
    expect(field.props.label).toBe("目录备注")
    expect(field.props.placeholder).toBe("备注（可选）")

    fixture.editor!.SetText("Frontend")
    field.props.onSubmit({ text: "Frontend" })
    await fixture.flush()
    expect(fixture.callsFor("addDirectory").at(-1)!.input).toEqual({
      sessionID: "ses_gui",
      projectID: "p1",
      path: repoB,
      description: "Frontend",
    })
    root = fixture.renderPanel()!
    expect(allText(projectCard(root, "p1"))).toContain("Frontend")

    row = dirNode(projectCard(root, "p1"), 0)!
    byKey(row, "edit-note")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    row = dirNode(projectCard(root, "p1"), 0)!
    byKey(row, "note-field")!.props.onSubmit({ text: "" })
    await fixture.flush()
    expect(fixture.callsFor("addDirectory").at(-1)!.input.description).toBe("")
    root = fixture.renderPanel()!
    expect(allText(projectCard(root, "p1"))).toContain("无备注")
  })

  test("removes a directory after inline confirmation", async () => {
    const fixture = createFixture()
    const shop = shopProject()
    const updated = { ...shop, directories: [{ path: repoC }] }
    fixture.setRpc((method) => {
      if (method === "state") return rpcOk({ projects: [shop], currentProjectID: "p1" })
      if (method === "removeDirectory") {
        return rpcOk({ path: repoB, project: updated, projects: [updated], currentProjectID: "p1" })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    byKey(dirNode(projectCard(root, "p1"), 0), "remove-directory")!.props.onPress()
    root = fixture.renderPanel()!
    expect(allText(root)).toContain("仅从项目中移除该目录，不会删除磁盘上的文件。")
    byKey(projectCard(root, "p1"), "remove-cancel")!.props.onPress()
    root = fixture.renderPanel()!
    expect(byKey(projectCard(root, "p1"), "confirm-remove")).toBeNull()
    expect(fixture.callsFor("removeDirectory")).toHaveLength(0)

    byKey(dirNode(projectCard(root, "p1"), 0), "remove-directory")!.props.onPress()
    root = fixture.renderPanel()!
    const confirm = byKey(projectCard(root, "p1"), "confirm-remove")!
    expect(confirm.props.variant).toBe("danger")
    confirm.props.onPress()
    await fixture.flush()
    expect(fixture.callsFor("removeDirectory")).toEqual([
      {
        rpcId: RPC_ID,
        method: "removeDirectory",
        input: { sessionID: "ses_gui", projectID: "p1", path: repoB },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPanel()!
    expect(allText(projectCard(root, "p1"))).not.toContain(repoB)
    expect(allText(projectCard(root, "p1"))).toContain(repoC)
  })
})

describe("GUI panel sessions, errors and stale responses", () => {
  test("updates the current marker when switching sessions and refreshes on focus", async () => {
    const fixture = createFixture()
    const second = { id: "ses_other", serverId: "local", directory: "D:\\work\\secondary" }
    fixture.addSession(second)
    fixture.setRpc((method, input) => {
      if (method === "state") {
        if (input.sessionID === "ses_other") {
          return rpcOk({ projects: [shopProject(), docsProject()], currentProjectID: "p2" })
        }
        return rpcOk({ projects: [shopProject(), docsProject()], currentProjectID: "p1" })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })

    let root = await mountPanel(fixture)
    expect(allText(root)).toContain("当前会话自动使用项目：Shop")
    expect(byKey(projectCard(root, "p2"), "current-badge")).toBeNull()

    fixture.renderPanel({ sessionId: "ses_other", directory: second.directory })
    await fixture.flush()
    root = fixture.renderPanel({ sessionId: "ses_other", directory: second.directory })!
    expect(allText(root)).toContain("当前会话自动使用项目：Docs")
    expect(byKey(projectCard(root, "p2"), "current-badge")).not.toBeNull()
    expect(byKey(projectCard(root, "p1"), "current-badge")).toBeNull()
    expect(fixture.callsFor("state")).toHaveLength(2)
    expect(fixture.callsFor("state")[1]).toEqual({
      rpcId: RPC_ID,
      method: "state",
      input: { sessionID: "ses_other" },
      options: { server: "local", directory: "D:\\work\\secondary" },
    })

    const focusProps = { sessionId: "ses_other", directory: second.directory }
    fixture.focusPanel(focusProps)
    await fixture.flush()
    expect(fixture.callsFor("state")).toHaveLength(3)
    root = fixture.renderPanel(focusProps)!
    expect(byKey(projectCard(root, "p2"), "current-badge")).not.toBeNull()
  })

  test("shows load errors with retry and recovers", async () => {
    const fixture = createFixture()
    let fail = true
    fixture.setRpc((method) => {
      if (method !== "state") throw new Error(`Unexpected RPC method: ${method}`)
      if (fail) return rpcError("session_not_found", "Session not found: ses_gui")
      return rpcOk({ projects: [shopProject()], currentProjectID: "p1" })
    })

    let root = await mountPanel(fixture)
    const alert = byKey(root, "load-error")
    expect(alert).not.toBeNull()
    expect(alert!.props.role).toBe("alert")
    expect(alert!.props.fill).toBe("status-danger-bg")
    expect(allText(root)).toContain("Session not found: ses_gui")
    const retry = byKey(root, "retry")!
    expect(retry.props.text).toBe("重试")

    fail = false
    retry.props.onPress()
    expect(allText(fixture.renderPanel())).toContain("正在加载项目…")
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(allText(root)).not.toContain("Session not found")
    expect(byKey(root, "load-error")).toBeNull()
    expect(allText(root)).toContain("Shop")
    expect(fixture.callsFor("state")).toHaveLength(2)
  })

  test("shows action errors while keeping the current list and handles rejected RPCs", async () => {
    const fixture = createFixture()
    fixture.setRpc((method) => {
      if (method === "state") return rpcOk({ projects: [shopProject()], currentProjectID: "p1" })
      if (method === "addDirectory") return rpcError("directory_in_use", "already belongs to another project")
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    fixture.setPicker("D:\\work\\repo-x")
    let root = await mountPanel(fixture)
    byKey(projectCard(root, "p1"), "add-directory")!.props.onPress()
    await fixture.flush()
    root = fixture.renderPanel()!
    expect(byKey(root, "action-error")).not.toBeNull()
    expect(allText(root)).toContain(catalogs.zh["error.directoryInUse"]!)
    expect(allText(root)).toContain("Shop")
    expect(allText(root)).toContain(repoB)
    expect(byKey(projectCard(root, "p1"), "add-directory")!.props.disabled).toBe(false)

    const rejecting = createFixture()
    rejecting.setRpc(() => Promise.reject(new Error("network down")))
    const rejectedRoot = await mountPanel(rejecting)
    expect(byKey(rejectedRoot, "load-error")).not.toBeNull()
    expect(allText(rejectedRoot)).toContain("network down")
  })

  test("ignores stale load responses that arrive after a newer request", async () => {
    const fixture = createFixture()
    const first = deferred<any>()
    const second = deferred<any>()
    let count = 0
    fixture.setRpc((method) => {
      if (method !== "state") throw new Error(`Unexpected RPC method: ${method}`)
      count += 1
      return count === 1 ? first.promise : second.promise
    })

    fixture.renderPanel()
    await fixture.tick()
    expect(fixture.callsFor("state")).toHaveLength(1)

    fixture.focusPanel()
    await fixture.tick()
    expect(fixture.callsFor("state")).toHaveLength(2)

    second.resolve(rpcOk({ projects: [shopProject()], currentProjectID: "p1" }))
    await fixture.tick()
    expect(allText(fixture.renderPanel())).toContain("Shop")

    first.resolve(rpcOk({ projects: [docsProject()], currentProjectID: null }))
    await fixture.flush()
    const root = fixture.renderPanel()!
    expect(allText(root)).toContain("Shop")
    expect(allText(root)).not.toContain("Docs")
  })
})
