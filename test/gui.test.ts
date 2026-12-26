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
    box: (props?: Record<string, any>, children?: UiNode[]) => node("box", props, children),
    frame: (props?: Record<string, any>, children?: UiNode[]) => node("frame", props, children),
    text: (content: string, props?: Record<string, any>) =>
      node("text", { content, ...(props || {}) }),
    icon: (name: string, props?: Record<string, any>) => node("icon", { name, ...(props || {}) }),
    spacer: (props?: Record<string, any>) => node("spacer", props),
    divider: (props?: Record<string, any>) => node("divider", props),
    loader: (props?: Record<string, any>) => node("loader", props),
    button: (props?: Record<string, any>) => node("button", props),
    iconButton: (props?: Record<string, any>) => node("iconButton", props),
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

function allText(rootNode: UiNode | null | undefined) {
  const parts: string[] = []
  walk(rootNode, (node) => {
    if (node.type === "text" && typeof node.props.content === "string") parts.push(node.props.content)
  })
  return parts.join("\n")
}

const repoB = "D:\\work\\repo-b"
const repoC = "D:\\work\\repo-c"

function createFixture(options: { locale?: LocaleId; session?: any } = {}) {
  const locale = options.locale ?? "zh"
  const defaultSession = { id: "ses_gui", serverId: "local", directory: "D:\\work\\primary" }
  let session: any = options.session === undefined ? defaultSession : options.session

  const calls: Array<{ rpcId: string; method: string; input: any; options: any }> = []
  const pickerCalls: any[] = []
  let pickerResult: string | null = null
  let pickerError: Error | null = null
  let rpcHandler: (method: string, input: any, options: any) => any = (method) => {
    if (method === "list") return rpcOk({ directories: [] })
    throw new Error(`Unexpected RPC method: ${method}`)
  }

  let openPopoverId: string | null = null
  let openPopoverSpec: any = null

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
      return session !== null && id === session.id ? session : null
    },
    Routed: () => session,
    RoutedChanged,
  }

  const Server = {
    RpcAsync(rpcId: string, method: string, input: any, rpcOptions: any) {
      calls.push({
        rpcId,
        method,
        input: input === undefined ? undefined : structuredClone(input),
        options: rpcOptions === undefined ? undefined : structuredClone(rpcOptions),
      })
      return Promise.resolve(rpcHandler(method, input, rpcOptions))
    },
  }

  const Popover = {
    Open(spec: any) {
      openPopoverId = spec.id
      openPopoverSpec = structuredClone(spec)
    },
    Toggle(spec: any) {
      if (openPopoverId === spec.id) {
        openPopoverId = null
        openPopoverSpec = null
      } else {
        openPopoverId = spec.id
        openPopoverSpec = structuredClone(spec)
      }
    },
    Close() {
      openPopoverId = null
      openPopoverSpec = null
    },
    IsOpen(id: string) {
      return openPopoverId === id
    },
  }

  const Workspace = {
    async PickDirectoryAsync(opts?: any) {
      pickerCalls.push(opts === undefined ? undefined : structuredClone(opts))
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

  async function flush() {
    for (let round = 0; round < 50; round += 1) {
      await Promise.resolve()
      if (pendingTasks.length === 0) {
        await Promise.resolve()
        if (pendingTasks.length === 0) return
      }
      const batch = pendingTasks.splice(0)
      await Promise.all(batch.map((item) => Promise.resolve(item).catch(() => undefined)))
    }
  }

  let editor: ReturnType<typeof createEditor> | null = null
  const slots = new Map<string, any>()
  const popovers = new Map<string, any>()
  const services: Record<string, any> = {
    I18n,
    Sessions,
    Server,
    Popover,
    Workspace,
  }
  const ctx = {
    CreateSignal: () => createSignal(),
    CreateEditor(initial?: string) {
      editor = createEditor(initial)
      return editor
    },
    Disposing,
    GetService(name: string) {
      if (!(name in services)) throw new Error(`Unknown service: ${name}`)
      return services[name]
    },
    AddSlot(spec: any) {
      slots.set(spec.id, spec)
      return { Refresh() {} }
    },
    AddPopover(spec: any) {
      popovers.set(spec.id, spec)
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

  function renderHeader(props: Record<string, any> = {}) {
    const slot = slots.get("header")
    if (!slot) throw new Error("header slot not registered")
    return slot.render(view, {
      sessionId: session ? session.id : "ses_gui",
      directory: session ? session.directory : "",
      active: true,
      compact: false,
      shown: true,
      ...props,
    }) as UiNode | null
  }

  function renderPopover() {
    const popover = popovers.get("directories")
    if (!popover) throw new Error("directories popover not registered")
    return popover.render(view, {}) as UiNode | null
  }

  return {
    ctx,
    slots,
    popovers,
    calls,
    pickerCalls,
    renderHeader,
    renderPopover,
    flush,
    RoutedChanged,
    Disposing,
    get editor() {
      return editor
    },
    get openPopoverSpec() {
      return openPopoverSpec
    },
    isPopoverOpen: () => openPopoverId !== null,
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
      session = next
    },
    routeTo(next: any) {
      session = next
      RoutedChanged.Fire(next)
    },
  }
}

async function openFixture(fixture: ReturnType<typeof createFixture>) {
  fixture.renderHeader()!.props.onPress()
  await fixture.flush()
}

describe("GUI manifest, exports and locales", () => {
  test("package exports the GUI manifest and the manifest requests server-write", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(pkg.files).toContain("gui")

    const toml = readFileSync(path.join(guiDir, "plugin.toml"), "utf8")
    const id = /^id\s*=\s*"([^"]+)"/m.exec(toml)?.[1]
    expect(id).toMatch(/^[a-z][a-z0-9-]{0,63}$/)
    expect(toml).toContain('entry = "init.js"')
    expect(toml).toContain('contract = "1.22"')
    expect(toml).toMatch(/^capabilities\s*=\s*\["server-write"\]/m)
    expect(initSource).not.toMatch(/^\s*(import|export)\s/m)
  })

  test("Chinese and English catalogs have the same keys and placeholders", () => {
    expect(Object.keys(catalogs.zh).sort()).toEqual(Object.keys(catalogs.en).sort())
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

describe("GUI header and popover", () => {
  test("registers a session.header slot after details and a directories popover", () => {
    const fixture = createFixture()
    const slot = fixture.slots.get("header")
    expect(slot.at).toBe("session.header")
    expect(slot.order).toBe(30)
    expect(fixture.popovers.has("directories")).toBe(true)
  })

  test("shows the 28px header button only when the session exists, localized", () => {
    const missing = createFixture({ session: null })
    expect(missing.renderHeader()).toBeNull()

    const zh = createFixture()
    const button = zh.renderHeader()!
    expect(button.type).toBe("iconButton")
    expect(button.props.key).toBe("multi-root-trigger")
    expect(button.props.icon).toBe("folder")
    expect(button.props.size).toBe("normal")
    expect(button.props.variant).toBe("ghost-muted")
    expect(button.props.label).toBe("附加目录")
    expect(button.props.help).toBe("附加目录")
    expect(button.props.expanded).toBe(false)

    const en = createFixture({ locale: "en" })
    const english = en.renderHeader()!
    expect(english.props.label).toBe("Additional directories")
    expect(english.props.help).toBe("Additional directories")
  })

  test("opens the popover, lists directories and shows the loading, empty and closed states", async () => {
    const fixture = createFixture()
    let resolveList: ((value: any) => void) | undefined
    fixture.setRpc((method) => {
      if (method !== "list") throw new Error(`Unexpected RPC method: ${method}`)
      return new Promise<any>((resolve) => {
        resolveList = resolve
      })
    })
    fixture.renderHeader()!.props.onPress()

    expect(fixture.isPopoverOpen()).toBe(true)
    expect(fixture.openPopoverSpec).toMatchObject({
      id: "directories",
      anchorKey: "session-header-anchor",
      triggerKey: "multi-root-trigger",
      side: "bottom",
      align: "end",
      gap: 8,
    })
    await Promise.resolve()
    expect(fixture.calls).toEqual([
      {
        rpcId: "opencode.multi-root",
        method: "list",
        input: { sessionID: "ses_gui" },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    expect(allText(fixture.renderPopover())).toContain("正在加载目录…")
    expect(fixture.renderHeader()!.props.expanded).toBe(true)

    resolveList!(rpcOk({ directories: [] }))
    await fixture.flush()
    const root = fixture.renderPopover()!
    const text = allText(root)
    expect(text).not.toContain("正在加载目录…")
    expect(text).toContain("尚未添加附加目录")
    expect(text).toContain("添加其他仓库或目录后，当前会话即可读取、搜索和修改其中的文件。")
    const add = findNode(root, (node) => node.props.key === "add")
    expect(add?.props.role).toBe("button")
    expect(add?.props.label).toBe("添加目录…")
    expect(add?.props.disabled).toBe(false)

    // Clicking the header button again closes the popover without another request.
    fixture.renderHeader()!.props.onPress()
    expect(fixture.isPopoverOpen()).toBe(false)
    expect(fixture.calls).toHaveLength(1)
  })

  test("lists existing directories with notes and actions", async () => {
    const fixture = createFixture()
    fixture.setRpc(() =>
      rpcOk({
        directories: [
          { path: repoB, description: "Backend" },
          { path: repoC },
        ],
      }),
    )
    await openFixture(fixture)

    const root = fixture.renderPopover()!
    const text = allText(root)
    expect(text).toContain(repoB)
    expect(text).toContain("Backend")
    expect(text).toContain(repoC)
    expect(text).toContain("无备注")
    const editButtons = findNodes(root, (node) => node.type === "iconButton" && node.props.key === "edit")
    const removeButtons = findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove")
    expect(editButtons).toHaveLength(2)
    expect(removeButtons).toHaveLength(2)
    expect(editButtons[0]!.props.label).toBe("编辑备注")
    expect(editButtons[0]!.props.help).toBe("编辑备注")
    expect(editButtons[0]!.props.size).toBe("small")
    expect(removeButtons[0]!.props.label).toBe("移除")
    expect(removeButtons[0]!.props.help).toBe("移除")
  })

  test("adds a picked directory immediately and passes the session scope", async () => {
    const fixture = createFixture()
    fixture.setRpc((method, input) => {
      if (method === "list") return rpcOk({ directories: [] })
      if (method === "add") {
        return rpcOk({
          path: input.path,
          added: true,
          updated: false,
          directories: [{ path: input.path, description: "Backend" }],
        })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    fixture.setPicker(repoB)
    await openFixture(fixture)

    const add = findNode(fixture.renderPopover(), (node) => node.props.key === "add")!
    add.props.onPress()
    await fixture.flush()

    expect(fixture.pickerCalls).toEqual([{ title: "选择要添加的目录" }])
    expect(fixture.calls.filter((call) => call.method === "add")).toEqual([
      {
        rpcId: "opencode.multi-root",
        method: "add",
        input: { sessionID: "ses_gui", path: repoB },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    const root = fixture.renderPopover()!
    expect(allText(root)).toContain(repoB)
    expect(allText(root)).toContain("Backend")
    expect(allText(root)).not.toContain("尚未添加附加目录")
  })

  test("cancelling the folder picker leaves the list unchanged without an error", async () => {
    const fixture = createFixture()
    await openFixture(fixture)
    fixture.setPicker(null)

    findNode(fixture.renderPopover(), (node) => node.props.key === "add")!.props.onPress()
    await fixture.flush()

    expect(fixture.pickerCalls).toHaveLength(1)
    expect(fixture.calls.filter((call) => call.method === "add")).toHaveLength(0)
    const root = fixture.renderPopover()!
    expect(allText(root)).toContain("尚未添加附加目录")
    expect(findNode(root, (node) => node.props.key === "action-error")).toBeNull()
    expect(findNode(root, (node) => node.props.key === "add")!.props.disabled).toBe(false)
  })

  test("shows a folder picker failure inside the popover", async () => {
    const fixture = createFixture()
    await openFixture(fixture)
    fixture.setPickerError(new Error("picker crashed"))

    findNode(fixture.renderPopover(), (node) => node.props.key === "add")!.props.onPress()
    await fixture.flush()

    const root = fixture.renderPopover()!
    expect(findNode(root, (node) => node.props.key === "action-error")).not.toBeNull()
    expect(allText(root)).toContain("picker crashed")
    expect(fixture.calls.filter((call) => call.method === "add")).toHaveLength(0)
  })
})

describe("GUI error handling", () => {
  test("shows list failures in the popover and retries", async () => {
    const fixture = createFixture()
    let failList = true
    fixture.setRpc((method) => {
      if (method !== "list") throw new Error(`Unexpected RPC method: ${method}`)
      if (failList) return rpcError("session_not_found", "Session not found: ses_gui")
      return rpcOk({ directories: [{ path: repoB, description: "Backend" }] })
    })

    await openFixture(fixture)
    let root = fixture.renderPopover()!
    const alert = findNode(root, (node) => node.props.key === "load-error")
    expect(alert).not.toBeNull()
    expect(alert!.props.role).toBe("alert")
    expect(alert!.props.fill).toBe("status-danger-bg")
    expect(allText(root)).toContain("Session not found: ses_gui")

    failList = false
    const retry = findNode(root, (node) => node.type === "button" && node.props.key === "retry")!
    expect(retry.props.text).toBe("重试")
    retry.props.onPress()
    expect(allText(fixture.renderPopover())).toContain("正在加载目录…")
    await fixture.flush()

    root = fixture.renderPopover()!
    expect(allText(root)).not.toContain("Session not found")
    expect(findNode(root, (node) => node.props.key === "load-error")).toBeNull()
    expect(allText(root)).toContain(repoB)
    expect(allText(root)).toContain("Backend")
    expect(fixture.calls.filter((call) => call.method === "list")).toHaveLength(2)
  })

  test("shows add failures inside the popover and keeps the empty state", async () => {
    const fixture = createFixture()
    fixture.setRpc((method) => {
      if (method === "list") return rpcOk({ directories: [] })
      if (method === "add") return rpcError("invalid_path", "Not a directory: C:\\bad")
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    fixture.setPicker("C:\\bad")
    await openFixture(fixture)

    findNode(fixture.renderPopover(), (node) => node.props.key === "add")!.props.onPress()
    await fixture.flush()

    const root = fixture.renderPopover()!
    const alert = findNode(root, (node) => node.props.key === "action-error")
    expect(alert).not.toBeNull()
    expect(allText(root)).toContain("Not a directory: C:\\bad")
    expect(allText(root)).toContain("尚未添加附加目录")
    expect(findNode(root, (node) => node.props.key === "add")!.props.disabled).toBe(false)
  })

  test("localizes the primary directory error for the picked folder", async () => {
    const fixture = createFixture()
    fixture.setRpc((method) => {
      if (method === "list") return rpcOk({ directories: [] })
      if (method === "add") {
        return rpcError("primary_directory", `${repoB} is already the session's primary working directory.`)
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    fixture.setPicker(repoB)
    await openFixture(fixture)

    findNode(fixture.renderPopover(), (node) => node.props.key === "add")!.props.onPress()
    await fixture.flush()

    const root = fixture.renderPopover()!
    const text = allText(root)
    expect(text).toContain(`${repoB} 已是当前会话的主工作目录。`)
    expect(text).not.toContain("is already the session's primary working directory.")
    expect(allText(root)).toContain("尚未添加附加目录")
  })
})

describe("GUI editing and removing", () => {
  test("edits a directory note inline and can cancel", async () => {
    const fixture = createFixture()
    const addInputs: any[] = []
    fixture.setRpc((method, input) => {
      if (method === "list") return rpcOk({ directories: [{ path: repoB, description: "Backend" }] })
      if (method === "add") {
        addInputs.push(input)
        const description = typeof input.description === "string" ? input.description.trim() : ""
        return rpcOk({
          path: repoB,
          added: false,
          updated: true,
          directories: [{ path: repoB, ...(description ? { description } : {}) }],
        })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    await openFixture(fixture)

    findNode(
      fixture.renderPopover(),
      (node) => node.type === "iconButton" && node.props.key === "edit",
    )!.props.onPress()
    expect(fixture.editor!.Text()).toBe("Backend")

    let root = fixture.renderPopover()!
    const field = findNode(root, (node) => node.type === "field")
    expect(field).not.toBeNull()
    expect(field!.props.editor).toBe(fixture.editor)
    expect(field!.props.label).toBe("目录备注")
    expect(field!.props.placeholder).toBe("备注（可选）")

    // Cancel leaves the note untouched and does not call the RPC.
    findNode(root, (node) => node.type === "button" && node.props.key === "edit-cancel")!.props.onPress()
    expect(fixture.editor!.Text()).toBe("Backend")
    expect(addInputs).toHaveLength(0)
    root = fixture.renderPopover()!
    expect(findNode(root, (node) => node.type === "field")).toBeNull()
    expect(allText(root)).toContain("Backend")

    // Edit again and submit from the field; the raw text is sent and the server response is shown.
    findNode(
      root,
      (node) => node.type === "iconButton" && node.props.key === "edit",
    )!.props.onPress()
    root = fixture.renderPopover()!
    fixture.editor!.SetText("  New note  ")
    findNode(root, (node) => node.type === "field")!.props.onSubmit({ text: "  New note  " })
    await fixture.flush()

    expect(addInputs).toEqual([{ sessionID: "ses_gui", path: repoB, description: "  New note  " }])
    root = fixture.renderPopover()!
    expect(findNode(root, (node) => node.type === "field")).toBeNull()
    expect(allText(root)).toContain("New note")
    expect(allText(root)).not.toContain("  New note  ")
  })

  test("keeps the edit field and shows the failure when saving a note fails", async () => {
    const fixture = createFixture()
    fixture.setRpc((method) => {
      if (method === "list") return rpcOk({ directories: [{ path: repoB, description: "Backend" }] })
      if (method === "add") return rpcError("failed", "Unable to update the session.")
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    await openFixture(fixture)

    findNode(
      fixture.renderPopover(),
      (node) => node.type === "iconButton" && node.props.key === "edit",
    )!.props.onPress()
    fixture.editor!.SetText("Broken")
    findNode(fixture.renderPopover(), (node) => node.type === "field")!.props.onSubmit({ text: "Broken" })
    await fixture.flush()

    const root = fixture.renderPopover()!
    expect(findNode(root, (node) => node.type === "field")).not.toBeNull()
    expect(fixture.editor!.Text()).toBe("Broken")
    expect(allText(root)).toContain("Unable to update the session.")
    const save = findNode(root, (node) => node.type === "button" && node.props.key === "edit-save")!
    expect(save.props.loading).toBe(false)
  })

  test("removes a directory after inline confirmation and reports failures inline", async () => {
    const fixture = createFixture()
    let directories = [
      { path: repoB, description: "Backend" },
      { path: repoC, description: "Tools" },
    ]
    let failRemove = false
    fixture.setRpc((method, input) => {
      if (method === "list") return rpcOk({ directories })
      if (method === "remove") {
        if (failRemove) return rpcError("not_found", "Additional directory not found: missing")
        directories = directories.filter((entry) => entry.path !== input.path)
        return rpcOk({ path: input.path, directories })
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    await openFixture(fixture)

    let root = fixture.renderPopover()!
    findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove")[0]!.props.onPress()
    root = fixture.renderPopover()!
    expect(allText(root)).toContain("仅撤销当前会话对该目录的访问授权，不会删除磁盘上的文件。")
    const confirmRemove = findNode(root, (node) => node.type === "button" && node.props.key === "confirm-remove")!
    expect(confirmRemove.props.text).toBe("移除")
    expect(confirmRemove.props.variant).toBe("danger")

    // Cancel keeps both directories and sends no RPC.
    findNode(root, (node) => node.type === "button" && node.props.key === "confirm-cancel")!.props.onPress()
    expect(fixture.calls.filter((call) => call.method === "remove")).toHaveLength(0)
    root = fixture.renderPopover()!
    expect(allText(root)).not.toContain("仅撤销当前会话")
    expect(
      findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove"),
    ).toHaveLength(2)

    // Confirm removes the first directory.
    findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove")[0]!.props.onPress()
    root = fixture.renderPopover()!
    findNode(root, (node) => node.type === "button" && node.props.key === "confirm-remove")!.props.onPress()
    await fixture.flush()

    expect(fixture.calls.filter((call) => call.method === "remove")).toEqual([
      {
        rpcId: "opencode.multi-root",
        method: "remove",
        input: { sessionID: "ses_gui", path: repoB },
        options: { server: "local", directory: "D:\\work\\primary" },
      },
    ])
    root = fixture.renderPopover()!
    expect(allText(root)).not.toContain(repoB)
    expect(allText(root)).toContain(repoC)
    expect(allText(root)).toContain("Tools")

    // A failed removal shows the error and keeps the remaining row.
    failRemove = true
    findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove")[0]!.props.onPress()
    root = fixture.renderPopover()!
    findNode(root, (node) => node.type === "button" && node.props.key === "confirm-remove")!.props.onPress()
    await fixture.flush()

    root = fixture.renderPopover()!
    expect(findNode(root, (node) => node.props.key === "action-error")).not.toBeNull()
    expect(allText(root)).toContain("Additional directory not found: missing")
    expect(
      findNodes(root, (node) => node.type === "iconButton" && node.props.key === "remove"),
    ).toHaveLength(1)
    expect(allText(root)).toContain("Tools")
  })
})

describe("GUI session scoping", () => {
  test("passes the session's server and directory to RPC and closes when the routed session changes", async () => {
    const remote = { id: "ses_remote", serverId: "remote-key", directory: "E:\\work\\other" }
    const fixture = createFixture({ session: remote })
    await openFixture(fixture)

    expect(fixture.calls[0]).toEqual({
      rpcId: "opencode.multi-root",
      method: "list",
      input: { sessionID: "ses_remote" },
      options: { server: "remote-key", directory: "E:\\work\\other" },
    })
    expect(fixture.isPopoverOpen()).toBe(true)

    fixture.routeTo({ id: "ses_other", serverId: "local", directory: "D:\\work\\other" })
    expect(fixture.isPopoverOpen()).toBe(false)

    // A newly opened popover belongs to the new routed session.
    await openFixture(fixture)
    expect(fixture.calls.at(-1)).toEqual({
      rpcId: "opencode.multi-root",
      method: "list",
      input: { sessionID: "ses_other" },
      options: { server: "local", directory: "D:\\work\\other" },
    })
  })
})
