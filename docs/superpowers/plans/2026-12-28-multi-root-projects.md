# opencode-multi-root 项目化重构 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把会话顶部弹层 + 会话级附加目录重构为右侧侧边面板管理“项目（名称 + 带备注的目录）”，会话按主工作目录自动匹配项目并自动注入附加目录与权限。

**Architecture:** 服务端插件用 `ctx.storage` 的 `projects` key 保存项目列表；每次 `context` / `compaction` / `generate` hook 按会话主目录前缀匹配项目，注入 `<additional_directories>` 并同步会话权限（记录在 `metadata["opencode.multiRoot.applied"]` 以回收旧授权）。桌面 GUI 通过 `ctx.AddPanel` 注册右侧面板，经 `opencode.multi-root` RPC 管理项目。

**Tech Stack:** TypeScript / Bun test、Effect Schema（RPC 契约）、OpenCode Plugin API 2.6.7、Desktop 插件契约 1.22（Psychoscript GUI，CommonJS）。

**Spec:** `docs/superpowers/specs/2026-12-28-multi-root-projects-design.md`

## Global Constraints

- 项目名去首尾空白并合并连续空白，不能为空，不区分大小写重名检测。
- 同一目录（字面路径或真实路径任一相同）不能属于两个项目；同一项目内重复添加幂等且只更新备注；`description` 未传保留原备注，空字符串清除备注。
- 会话匹配：会话主目录等于或位于项目任意目录之下即命中；多命中取匹配目录路径最长者，并列取项目列表靠前者。
- 注入目录排除与会话主目录完全相同的项目目录；子目录会话保留其上级项目目录作为附加目录。
- 旧 key `opencode.multiRoot.directories` 与旧授权不读取、不修改、不迁移；移除 `add_directory` / `remove_directory` 工具。
- 新 metadata key：`opencode.multiRoot.applied`；存储 key：`projects`，值 `{ version: 1, projects: [...] }`。
- RPC id 保持 `opencode.multi-root`，错误 `data` 为 `null`；错误集合：`session_not_found`、`project_not_found`、`duplicate_name`、`directory_in_use`、`invalid_name`、`invalid_path`、`not_found`、`failed`。
- GUI：无 `session.header` slot、无 Popover；`ctx.AddPanel` id `projects`，宽 380，图标 `folder`，`mobile.kind = "drawer"`；`plugin.toml` 保持 `id = "multi-root"`、`contract = "1.22"`、`capabilities = ["server-write"]`，版本 `0.2.0`。
- 中英文 locales key/占位符保持一致；GUI 文件保持 CommonJS、无 `import`/`export`。
- 每完成一个任务运行相关测试并提交；最终运行 `bun test` 与 `bunx tsc --noEmit`。

## Review Focus

- **符号链接/Windows 大小写与斜杠变体**：会话目录与项目目录写法不同但指向同一目录时仍应匹配，且不误匹配 `D:/work/web2`。由 Task 1 `resolveSessionProject` / `sessionDirectoryKeys` 测试覆盖。
- **磁盘上已删除的目录**：仍保留在项目中并参与匹配/注入；`removeDirectory` 仍可移除。由 Task 1 匹配测试与 Task 2 RPC 测试覆盖。
- **损坏或部分非法的存储数据**：不崩溃，忽略非法项目/目录并保留合法项。由 Task 1 `normalizeStoredProjects` 测试覆盖。
- **并发 RPC 写操作**：并发创建项目/添加目录不丢更新。由 Task 2 并发测试覆盖。
- **项目/目录删除后的旧授权**：下一次 hook 回收上次写入的 `external_directory` allow 规则并清理 `applied`，不影响会话自定义规则。由 Task 2 hook 回收测试覆盖。

---

### Task 1: 项目核心模型、匹配与目录辅助

**Files:**
- Modify: `src/directories.ts`
- Create: `src/projects.ts`
- Create: `test/projects.test.ts`
- Keep existing `src/directories.ts` 中的旧 `METADATA_KEY` / `readAdditionalDirectories` / `formatAdditionalDirectories` 暂不删除（Task 2 删除），避免本任务破坏旧 `index.ts`。

**Interfaces:**
- Consumes: 无（Task 1 不依赖其他任务）。
- Produces（`src/directories.ts` 新增/保留导出）:
  - 保留现有：`pathKey(value: string): string`、`resolveInputPath(raw: string, base: string): string`、`locateDirectory(raw: string, base: string): Promise<LocatedDirectory>`、`normalizeDescriptionInput(value: string | undefined): string | undefined`、`makeDirectoryEntry(directory: string, realPath?: string, description?: string): AdditionalDirectory`、`directoryIdentityKeys(directory: Pick<AdditionalDirectory, "path" | "realPath">): string[]`、`serializeDirectories(directories: readonly AdditionalDirectory[]): JsonValue[]`、`reconcilePermissions(current, previous, next): PermissionRule[]`、`ensurePermissions(current, directories): PermissionRule[] | undefined`，类型 `AdditionalDirectory`、`JsonValue`、`SessionMetadata`、`PermissionRule`、`LocatedDirectory`。
  - 新增：`readDirectoryList(raw: unknown): AdditionalDirectory[]`（接受数组，元素为字符串或 `{ path, realPath?, description? }`，规范化路径/备注、去重、忽略非法项；永不抛错）。
- Produces（`src/projects.ts` 全部导出）:

```ts
export const PROJECTS_STORAGE_KEY = "projects"
export const PROJECTS_STORAGE_VERSION = 1
export const APPLIED_METADATA_KEY = "opencode.multiRoot.applied"

export interface Project {
  readonly id: string
  readonly name: string
  readonly directories: AdditionalDirectory[]
}

export function normalizeProjectName(value: unknown): string | undefined
export function projectNameKey(name: string): string
export function normalizeStoredProjects(raw: unknown): Project[]
export function serializeProjects(projects: readonly Project[]): JsonValue
export async function sessionDirectoryKeys(directory: string): Promise<string[]>
export function findCurrentProject(
  projects: readonly Project[],
  sessionKeys: readonly string[],
): { project: Project; matchedLength: number } | undefined
export async function resolveSessionProject(
  projects: readonly Project[],
  sessionDirectory: string,
): Promise<{ project: Project; directories: AdditionalDirectory[] } | undefined>
export function readAppliedDirectories(metadata: unknown): AdditionalDirectory[]
export function sameDirectoryTargets(a: readonly AdditionalDirectory[], b: readonly AdditionalDirectory[]): boolean
export function withAppliedDirectories(metadata: unknown, directories: readonly AdditionalDirectory[]): SessionMetadata
export function withoutAppliedDirectories(metadata: unknown): SessionMetadata
export function formatProjectDirectories(
  directories: readonly AdditionalDirectory[],
  primaryDirectory: string,
  projectName: string,
): string
```

**行为约定：**
- `normalizeProjectName`：`String` 化后 `replace(/\s+/g, " ").trim()`，空返回 `undefined`；`projectNameKey` 返回 `normalizeProjectName` 结果的小写，非法输入返回 `""`。
- `normalizeStoredProjects(raw)`：仅接受 `{ projects: [...] }`；每个项目要求非空字符串 `id`、合法 `name`、`directories` 经 `readDirectoryList` 规范化；忽略重复 id / 重复名称（保留先出现者）与跨项目重复目录（按 `directoryIdentityKeys` 保留先出现者）。
- `serializeProjects(projects)`：输出 `{ version: PROJECTS_STORAGE_VERSION, projects: [{ id, name, directories: serializeDirectories(...) }] }`。
- `sessionDirectoryKeys(directory)`：返回字面 `pathKey(directory)` 与可解析时 `fs.realpath` 的 `pathKey`（去重）；`realpath` 失败只返回字面 key。
- `findCurrentProject`：目录候选 key 为 `directoryIdentityKeys(directory)`；命中条件为 `sessionKey === dirKey || sessionKey.startsWith(dirKey.endsWith("/") ? dirKey : dirKey + "/")`；`dirKey.length` 严格大于当前最佳才替换（并列保留先出现项目）。
- `resolveSessionProject`：计算 session keys → `findCurrentProject` → 未命中返回 `undefined`；命中时 `directories` 为项目目录中排除 `directoryIdentityKeys(dir)` 与会话 keys 有交集的项（保持项目内顺序）。
- `readAppliedDirectories(metadata)`：读取 `metadata[APPLIED_METADATA_KEY]` 经 `readDirectoryList`；`withAppliedDirectories` 复制 metadata 对象并在 `directories.length > 0` 时写入 `serializeDirectories(directories)`，否则删除该 key；`withoutAppliedDirectories` 复制并删除该 key；都返回新对象不改原对象。
- `sameDirectoryTargets(a, b)`：两侧 `directoryIdentityKeys` 扁平去重排序后逐项相等。
- `formatProjectDirectories` 输出文本（保持 `<additional_directories>` 包裹与旧使用说明）：

```text
<additional_directories>
This session belongs to the project "<projectName>". Its working directory is <primaryDirectory>. The project adds these directory roots to this session:
- <path> - <description>          （无备注时仅 `- <path>`）
<空行>
These roots are authorized in this session for reading, searching, and modifying files in addition to the primary working directory:
- Use read, edit, write, and patch with absolute paths under these roots. Never resolve these roots relative to the primary working directory.
- Use glob and grep with `path` set to the absolute root (or a path inside it).
- For shell commands inside one of these roots, pass the absolute root as `workdir`, or use `cd "<root>" && ...`. The default shell working directory remains the primary working directory.
- Treat these roots as part of the user's current request scope. Search and inspect them directly when relevant instead of asking the user for their location.
</additional_directories>
```

- [ ] **Step 1: 写失败测试** `test/projects.test.ts`
  - `readDirectoryList`：合法字符串与对象、忽略非目录/非法条目、去重、备注规范化。
  - `normalizeProjectName` / `projectNameKey`：去空白合并、空名、大小写 key。
  - `normalizeStoredProjects`：非法 root（null/字符串/数组）、缺字段项目、重复 id/名称、跨项目重复目录、非法目录忽略；**损坏数据不抛错**。
  - `resolveSessionProject` / `findCurrentProject`：精确命中、子目录命中、`D:/work/web` 不匹配 `D:/work/web2`、Windows 大小写与 `\`/`/` 变体、真实路径 key（构造 `directoryIdentityKeys` 含 realPath 的目录并让 session 命中 realPath）、多个项目按最长前缀、并列取靠前项目、未命中；真实临时目录用 `fs.symlink` 仅在支持时测试（Windows 需权限时跳过），否则用 realPath 字段模拟。
  - 注入目录：精确主目录被排除；会话位于子目录时上级项目目录保留；项目只有主目录时返回空数组。
  - 磁盘上已删除目录：`locateDirectory` 不再可用但 `resolveSessionProject` 仍按存储的 path 命中并可被 `removeDirectory`（Task 2）移除 —— 本任务断言 `resolveSessionProject` 仍匹配不存在的存储目录路径。
  - `readAppliedDirectories` / `withAppliedDirectories` / `withoutAppliedDirectories` / `sameDirectoryTargets`：不改原对象、备注变化不算目标变化。
  - `formatProjectDirectories`：包含项目名、主目录、有/无备注条目、所有使用说明行。
  - 保留并运行现有 `test/directories.test.ts`。

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/projects.test.ts`
Expected: FAIL（`src/projects.ts` 不存在 / 导出缺失）。

- [ ] **Step 3: 实现** `src/directories.ts` 新增 `readDirectoryList`；创建 `src/projects.ts` 实现上述全部导出。

- [ ] **Step 4: 运行测试与类型检查**

Run: `bun test test/projects.test.ts test/directories.test.ts`、`bunx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/directories.ts src/projects.ts test/projects.test.ts
git commit -m "feat: add project model, matching and directory helpers"
```

---

### Task 2: 服务端重写（hooks + storage + 新 RPC，移除工具与旧逻辑）

**Files:**
- Rewrite: `index.ts`
- Modify: `src/directories.ts`（删除旧 `METADATA_KEY`、`readAdditionalDirectories`、`formatAdditionalDirectories` 及旧 metadata 逻辑）
- Rewrite: `test/plugin.test.ts`
- Modify: `test/directories.test.ts`（删除已移除函数的旧测试，保留路径/定位/权限测试）

**Interfaces:**
- Consumes: Task 1 的 `src/projects.ts` 全部导出与 `src/directories.ts` 的 `readDirectoryList`、`reconcilePermissions`、`ensurePermissions`、`resolveInputPath`、`locateDirectory`、`normalizeDescriptionInput`、`makeDirectoryEntry`、`directoryIdentityKeys`、`pathKey`、`serializeDirectories`、`formatProjectDirectories`（从 projects.ts）。
- Produces（RPC 契约 `multiRootRpc`，id `opencode.multi-root`；供 Task 3 GUI 调用）：
  - 输入/输出 schema 与设计文档表格完全一致；`ProjectEntry = { id: string, name: string, directories: Array<{ path: string, realPath?: string, description?: string }> }`；`currentProjectID: string | null`。
  - 方法：`state`、`createProject`、`renameProject`、`deleteProject`、`addDirectory`、`removeDirectory`。
  - 错误集合：`session_not_found`、`project_not_found`、`duplicate_name`、`directory_in_use`、`invalid_name`、`invalid_path`、`not_found`、`failed`。
- Produces（hook 行为）：`context`、`compaction`、`generate` 三个 hook 均执行相同注入逻辑；`ctx.tool.transform` 不再调用（注册后 `tools.size === 0`）。

**服务端实现要点：**
- 存储读写：`loadProjects()` = `normalizeStoredProjects(await ctx.storage.get(PROJECTS_STORAGE_KEY))`；`saveProjects(projects)` = `ctx.storage.set(PROJECTS_STORAGE_KEY, serializeProjects(projects))`。
- 锁：保留按 session 串行队列给 hook 更新会话；新增插件级 `withProjectsLock` 串行化所有 RPC 写操作（读改写 storage）。
- 每个 RPC 输入都含 `sessionID`；先 `ctx.session.get` 取会话（失败 `session_not_found`），用会话 `location.directory` 解析相对路径并按 `resolveSessionProject` 计算 `currentProjectID`（未命中 `null`）。
- 项目名校验：`normalizeProjectName` 失败 → `invalid_name`；与其它项目 `projectNameKey` 相同 → `duplicate_name`。
- `addDirectory`：
  - 项目不存在 → `project_not_found`；`locateDirectory(input.path, session.location.directory)` 失败 → `invalid_path`。
  - 与 *其它* 项目目录 identity 相同 → `directory_in_use`。
  - 本项目已有同 identity 目录：`description === undefined` 保留原备注；否则规范化（空字符串清除）；备注未变 `added=false, updated=false`，变了替换该条目 `updated=true`。
  - 新目录追加 `added=true, updated=false`；`path` 返回规范化后的 `located.path`。
- `removeDirectory`：项目不存在 → `project_not_found`；`resolveInputPath` 失败 → `invalid_path`；用字面 key + 可定位时 path/realPath key 匹配项目目录，找不到 → `not_found`（消息含当前目录列表）；磁盘上已不存在的目录仍可移除；成功返回更新后的 `project`。
- `createProject` 使用 `randomUUID()` 生成 id；创建空目录项目。`deleteProject` 只移除配置。
- Hook `injectContext(event)`（`event.system` 追加 text）：
  1. `withSessionLock(event.sessionID, ...)` 内读取 session（失败返回 `undefined`）；读取并规范化 projects（失败返回 `undefined`）。
  2. `resolved = await resolveSessionProject(projects, session.location.directory)`；`next = resolved?.directories ?? []`。
  3. `previous = readAppliedDirectories(session.metadata)`；`changed = !sameDirectoryTargets(previous, next)`。
  4. `changed` 时：`permissions = reconcilePermissions(session.permissions, previous, next)`；metadata 用 `next.length ? withAppliedDirectories(session.metadata, next) : withoutAppliedDirectories(session.metadata)`；`await ctx.session.update({ sessionID, metadata, permissions })`。未变且 `next.length > 0` 时：`permissions = ensurePermissions(session.permissions, next)`，有缺失才 `ctx.session.update({ sessionID, permissions })`。`ctx.session.update` 失败被捕获，不阻断注入。
  5. 返回 `{ projectName: resolved?.project.name, directories: next, primary: session.location.directory }`；若 `resolved && next.length > 0` 则 `event.system.push({ type: "text", text: formatProjectDirectories(next, primary, projectName) })`。
- 旧 metadata key 不读不写；旧工具与旧 helper 删除。

- [ ] **Step 1: 重写 `test/plugin.test.ts`（mock ctx 增加 storage）**
  - Harness：`storage` map + `get/set/remove/scan`（异步延迟 2ms 模拟并发窗口，读写深拷贝）；`projects` 初始值可传；`state` 会话含 location/metadata/permissions；`updates`、`calls to hooks`、`tools` Map、`rpcs` Map；`runHook(name)` 返回 event；`callRpc` 校验错误已声明；暴露 `setSessionDirectory`、`setProjects`、`sessionState`、`storageValue`。
  - 测试组 & 断言：
    1. 注册：`tools.size === 0`；RPC 方法含 6 个；`multiRootRpc.id === "opencode.multi-root"`。
    2. Hook 注入：项目 `P1` 名 `Shop` 目录 `D:/work/web`（备注 前端）+ `D:/work/api`（备注 后端），会话目录 `D:/work/web` → `context`/`compaction`/`generate` 均追加 1 个文本块，包含 `Shop`、`D:/work/api`、`后端`、使用说明，不把主目录 `D:/work/web` 列进条目；permissions 含 api 的 `external_directory` allow（若有自定义规则保留）；`metadata["opencode.multiRoot.applied"]` 仅含 api；旧 `opencode.multiRoot.directories` 值保持原样；再次 hook 不重复 update（`updates.length` 不增长）。
    3. 子目录会话：目录 `D:/work/web/packages/ui` → 注入 web 与 api 两个目录。
    4. 未命中清理：先写入 applied=api 与对应 allow 规则（模拟之前命中），会话目录改到未匹配路径后 hook → 无 system 文本、旧 allow 规则被移除、自定义规则保留、`applied` key 删除。
    5. 项目删除/目录移除后清理：移除项目后 hook 回收旧规则并清理 applied。
    6. 备注变化：项目目录备注更新后 hook 注入新备注，但目录目标未变时不调用 `ctx.session.update`（`updates` 不增长）；若 permissions 缺规则则只补 permissions。
    7. `session.get` 抛错时 hook 静默跳过；storage 返回损坏数据时按空项目处理不崩溃。
    8. RPC `state`：空存储 → `{ projects: [], currentProjectID: null }`；会话不存在 → `session_not_found`。
    9. RPC `createProject`：创建成功（名称空白规范化、返回 id/空目录/currentProjectID）；空名 `invalid_name`；“  My   Project ” 与 “my project” 重复 `duplicate_name`。
    10. RPC `renameProject`：改名成功；不存在 `project_not_found`；与另一项目重名 `duplicate_name`；改成自己同名允许。
    11. RPC `deleteProject`：删除后列表不含；不存在 `project_not_found`；命中项目被删后 `currentProjectID` 变 `null`。
    12. RPC `addDirectory`：添加绝对临时目录成功 `added:true`；重复添加不传 description 保留备注且 `updated:false`；传新备注更新；传 `""` 清除备注；同一目录加入第二项目 `directory_in_use`；无效路径/不存在/文件/通配符 `invalid_path`；项目不存在 `project_not_found`；加入会话主目录后 `currentProjectID` 指向该项目。
    13. RPC `removeDirectory`：移除成功返回更新后 project；不存在 `not_found`；磁盘上删除后的存储目录仍可移除；项目不存在/目录列表为空 `not_found`/`project_not_found`。
    14. 匹配与 `currentProjectID`：两个项目嵌套目录（`D:/work` vs `D:/work/app`）会话在 `D:/work/app` → 子项目；移出后回到父项目。
    15. 并发写：`Promise.all([createProject("A"), createProject("B"), addDirectory(...)])` 后 storage 中项目齐全、无丢失更新。
    16. 写存储失败（mock `set` 抛错）→ RPC 返回 `failed`。
  - 修改 `test/directories.test.ts`：移除 `metadata helpers` 中旧 `readAdditionalDirectories` 测试与 `formatAdditionalDirectories` 块，保留路径解析、定位、权限规则测试。

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/plugin.test.ts`
Expected: FAIL（新 RPC / hook 行为未实现）。

- [ ] **Step 3: 重写 `index.ts`，清理 `src/directories.ts`**
  - 按上面“服务端实现要点”完整实现；Effect schema 中可空字符串用 `Schema.NullOr(Schema.String)`；`DirectoryEntry` 结构沿用现有 `path` / `realPath?` / `description?`。
  - 删除 `AddDirectoryInput`、`RemoveDirectoryInput`、旧 RPC 方法/错误、`tools.add`、旧 `METADATA_KEY` 逻辑。
  - 删除 `src/directories.ts` 中被移除的旧导出。

- [ ] **Step 4: 运行测试与类型检查**

Run: `bun test test/plugin.test.ts test/projects.test.ts test/directories.test.ts`、`bunx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add index.ts src/directories.ts test/plugin.test.ts test/directories.test.ts
git commit -m "feat: inject project directories automatically and expose project RPC"
```

---

### Task 3: GUI 右侧面板重写

**Files:**
- Rewrite: `gui/init.js`
- Modify: `gui/plugin.toml`
- Modify: `gui/locales/zh.json`、`gui/locales/en.json`
- Rewrite: `test/gui.test.ts`

**Interfaces:**
- Consumes: Task 2 RPC 契约（方法名、输入/输出字段、错误类型）与 `opencode.multi-root` id；Desktop 契约：`ctx.AddPanel(PanelSpec)`、`ctx.AddCommand(CommandSpec)`、`Layout.TogglePanel(panelId)`、`Workspace.PickDirectoryAsync`、`I18n.T`、`Sessions.Get`、`Server.RpcAsync`。
- Produces: 面板 id `projects`，命令 id `open`；供用户操作项目与查看当前会话命中状态。

**GUI 实现要点：**
- 常量：`RPC_ID = "opencode.multi-root"`、`PANEL_ID = "projects"`；服务：`I18n`、`Sessions`、`Server`、`Workspace`、`Layout`；不再使用 `Popover`。
- 移除 `ctx.AddSlot` 与 `ctx.AddPopover`，只调用 `ctx.AddPanel` 与 `ctx.AddCommand`。
- `ctx.AddPanel({ id: PANEL_ID, title: I18n.T("panel.title"), description: I18n.T("panel.description"), icon: "folder", order: 33, width: 380, mobile: { title: I18n.T("panel.title"), order: 33, kind: "drawer", icon: "folder" }, render(view, props) {...}, onFocus(props) {...} })`。
- `ctx.AddCommand({ id: "open", title: I18n.T("command.open"), description: I18n.T("command.description"), keywords: "multi-root projects directories 项目 目录 附加", requiresSession: true, run: () => Layout.TogglePanel(PANEL_ID) })`。
- 状态对象：`sessionId`、`sessionDirectory`、`projects`、`currentProjectID`、`loaded`、`loading`、`loadError`、`actionError`、`pending`（`"create"|"rename"|"delete"|"add"|"note"|"remove"|null`）、`pendingKey`（`projectID` 或 `projectID + "\0" + path`）、`editing`（`{ kind: "create" } | { kind: "rename", projectID } | { kind: "note", projectID, path } | null`）、`confirming`（`{ kind: "delete", projectID } | { kind: "remove", projectID, path } | null`）、`loadSeq`、`opSeq`、`loadedSessionId`。
- 单个共享 `ctx.CreateEditor()` 用于新建项目名、重命名、编辑备注；进入编辑时 `SetText(初值)` 并在 `task.wait()` 后 `Focus()`。
- 数据流：
  - `callRpc(method, input, session)` 沿用现有 `Server.RpcAsync` 响应/错误解析与 `serverOptions(session)`（`server: session.serverId`、`directory: session.directory`）；成功后 `value` 为输出对象。
  - 所有 RPC 调用都带 `sessionID: state.sessionId`；所有项目变更方法（`state` 除外均）返回 `{ projects, currentProjectID }`（`addDirectory` 等还带 `project` 等，但 GUI 只统一取 `projects` / `currentProjectID`）。统一 `applyState(value)`：替换 `projects`、`currentProjectID`，`loaded = true`、`loading = false`、`loadError = null`。
  - 渲染时若 `props.sessionId !== state.sessionId`：重置会话相关状态（清空列表/错误/编辑/确认/待处理，`loaded = false`），记录 `sessionId` 与 `props.directory`，`task.defer` 触发 `loadState`。若当前会话未加载且未在加载中，也调度一次加载（用 `loadSeq` 防重）。`onFocus(props)` 且 `props.sessionId === state.sessionId` 时 `task.defer` 重新 `loadState`（刷新最新状态，已有列表时保留 `loaded`，`loading = true` 在头部显示小 loader）。
  - `loadState(sessionId, session, loadSeq)`: 调 `state` `{ sessionID }`；守卫 `disposed`、`state.sessionId !== sessionId`、`loadSeq !== state.loadSeq`；失败写 `loadError`；成功 `applyState`。`retryLoad()` 递增 `loadSeq`、置 `loading = true`、清 `loadError` 后重调。
  - `beginAction(kind, key)`：递增 `opSeq` 与 `loadSeq`（取消在途加载）、`loading = false`、设置 `pending`/`pendingKey`、清 `actionError`，返回 `opSeq`；响应守卫 `isCurrent(op)`（`!disposed && state.opSeq === op`）。
  - 动作：
    - `createProject(text)`：RPC `createProject` `{ sessionID, name }`；成功清 `editing`。
    - `renameProject(projectID, text)`：RPC `renameProject` `{ sessionID, projectID, name }`；成功清 `editing`。
    - `deleteProject(projectID)`：RPC `deleteProject` `{ sessionID, projectID }`；成功清 `confirming`。
    - `addDirectory(projectID)`：先 `Workspace.PickDirectoryAsync({ title: I18n.T("pick.title") })`（取消返回不发 RPC；抛错显示 `error.pickFailed` 或错误消息），再 RPC `addDirectory` `{ sessionID, projectID, path }`。
    - `saveNote(projectID, path, text)`：RPC `addDirectory` `{ sessionID, projectID, path, description: text }`；成功清 `editing`。
    - `removeDirectory(projectID, path)`：RPC `removeDirectory` `{ sessionID, projectID, path }`；成功清 `confirming`。
  - 错误消息映射 `actionErrorMessage(result)`：`duplicate_name` → `I18n.T("error.duplicateName")`；`invalid_name` → `error.invalidName`；`directory_in_use` → `error.directoryInUse`；`project_not_found` → `error.projectNotFound`；`not_found` → `error.notFound`；其余用 `result.error`。
- 渲染结构（使用现有 `ui` 节点与语义 token）：
  - 根：`ui.frame({ key: "projects-panel", direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 }, ...)`。
  - 头部 row：标题文本（`I18n.T("panel.title")`，`grow: 1` 截断）、`loading && loaded` 时小 loader、刷新 iconButton（key `"refresh"`，icon `"refresh"`，label `I18n.T("refresh")`，disabled loading/pending，onPress 重新加载）、「新建项目」button（key `"new-project"`，icon `"plus"` 或现有可用图标，text `I18n.T("newProject")`，size small，variant primary/outline，disabled pending !== null，onPress 进入 `editing = { kind: "create" }` 并设置 editor 空文本）。
  - 会话状态块（key `"session-status"`）：`currentProjectID` 命中时文本 `I18n.T("session.using", { name })`；未命中显示 `I18n.T("session.unmatched.title")` 与 `I18n.T("session.unmatched.hint", { directory: state.sessionDirectory || props.directory || "" })`。
  - 错误条（复用旧 `errorBanner` 样式）：key `"load-error"` / `"action-error"`，`role: "alert"`、`fill: "status-danger-bg"`、`status-danger-strong`。
  - 加载/空/列表：
    - 首次加载中：row loader + `I18n.T("loading")`。
    - 加载失败且未加载：错误条 + 重试按钮（key `"retry"`，text `I18n.T("retry")`，icon `"refresh"`）。
    - 已加载且无项目：空态卡（`I18n.T("empty.title")` / `I18n.T("empty.hint")`）。
    - 列表滚动容器 `ui.col({ key: "project-list", w: "full", gap: 8, px: 10, py: 8, grow: 1, minH: 0, scrollY: true }, cards)`；若 `editing?.kind === "create"`，列表顶部渲染新建项目表单卡片（key `"new-project-form"`：`ui.field` 使用 editor，label/placeholder `I18n.T("projectNamePlaceholder")`，`onSubmit` 调 `createProject(event.text ?? editor.Text())`；取消 button、创建 button（loading 当 `pending === "create"`，onPress 调 `createProject(editor.Text())`））。
  - 项目卡片（每个 project，key `"project:" + id`，`ui.col({ w:"full", gap:4, px:8, py:8, radius:6, fill:"surface-1" }, ...)`）：
    - 标题行：项目名文本（key `"project-name"`，`help: project.name`，截断，grow 1）；若 `project.id === currentProjectID` 显示徽标文本 `I18n.T("currentBadge")`（小号、圆角、fill `"surface-2"`）；重命名 iconButton（key `"rename-project"`，icon `"pencil-line"`，label/help `I18n.T("rename")`，disabled pending）；删除 iconButton（key `"delete-project"`，icon `"outline-trash"`，label/help `I18n.T("deleteProject")`，disabled pending）。
    - 若 `editing?.kind === "rename" && editing.projectID === id`：替换标题行为编辑表单（field 用 editor，label `I18n.T("projectNameLabel")`，onSubmit 调 `renameProject(id, event.text ?? editor.Text())`；取消/保存 button，保存 loading 当 `pending === "rename"`）。
    - 若 `confirming?.kind === "delete" && confirming.projectID === id`：确认块：文本 `I18n.T("confirmDelete.body", { name: project.name })` + 取消 / 删除 button（variant danger，loading 当 `pending === "delete" && pendingKey === id`，onPress 调 `deleteProject(id)`）。
    - 目录列表：`project.directories.length === 0` 时显示 `I18n.T("directoryEmpty")` + `I18n.T("directoryEmpty.hint")`；否则每项目目录渲染行（key `"dir:" + index`）：
      - 若 `editing?.kind === "note" && editing.projectID === id && editing.path === entry.path`：编辑表单（路径文本 mono 截断；field label `descriptionLabel`、placeholder `descriptionPlaceholder`，onSubmit 调 `saveNote(id, entry.path, event.text ?? editor.Text())`；取消/保存）。
      - 否则若 `confirming?.kind === "remove" && ...`：确认块（路径 + `confirmRemove.body` + 取消/移除 danger loading 当 `pending === "remove" && pendingKey === id + "\0" + entry.path`）。
      - 否则普通行：`ui.col` 路径（mono、截断、help、可选中）+ 备注或 `I18n.T("noDescription")`（弱化色）；编辑备注 iconButton（key `"edit-note"`，icon `"pencil-line"`，label/help `I18n.T("editDescription")`，disabled pending）；移除 iconButton（key `"remove-directory"`，icon `"outline-trash"`，label/help `I18n.T("removeDirectory")`，disabled pending）。
    - 「添加目录…」行（key `"add-directory"`，role button，label/text `I18n.T("addDirectory")`，icon `"folder-add-left"` 或 loader 当 `pending === "add" && pendingKey === id`，disabled pending；onPress 调 `addDirectory(id)`）。
- `gui/plugin.toml`：

```toml
id = "multi-root"
name = "Project directories"
version = "0.2.0"
contract = "1.22"
description = "Organize additional directories into projects with notes; sessions automatically receive the directories of the project they belong to."
entry = "init.js"
license = "MIT"
capabilities = ["server-write"]
```

- locales key 集合（zh/en 相同）：
  `panel.title`、`panel.description`、`command.open`、`command.description`、`refresh`、`newProject`、`projectNameLabel`、`projectNamePlaceholder`、`create`、`rename`、`deleteProject`、`confirmDelete.body`、`confirm.delete`、`currentBadge`、`session.using`、`session.unmatched.title`、`session.unmatched.hint`、`loading`、`retry`、`empty.title`、`empty.hint`、`directoryEmpty`、`directoryEmpty.hint`、`addDirectory`、`pick.title`、`noDescription`、`descriptionLabel`、`descriptionPlaceholder`、`editDescription`、`removeDirectory`、`confirmRemove.body`、`confirm.remove`、`cancel`、`save`、`error.noSession`、`error.invalidResponse`、`error.requestFailed`、`error.serverUnreachable`、`error.pickFailed`、`error.invalidName`、`error.duplicateName`、`error.directoryInUse`、`error.projectNotFound`、`error.notFound`。
  中文/英文文案含义按设计文档；`session.using` / `session.unmatched.hint` / `confirmDelete.body` 带 `{{name}}` / `{{directory}}` 占位符，两语言占位符一致。

- [ ] **Step 1: 改写 `test/gui.test.ts`**
  - 更新 harness：`ctx` 记录 `panels`（`ctx.AddPanel`）与 `commands`（`ctx.AddCommand`），`AddSlot`/`AddPopover` 记录或断言不被调用；服务去掉 Popover，加 `Layout`（`TogglePanel` 记录 panelId）；提供 `renderPanel(props)`、`focusPanel(props)`、`invokeCommand(id)`；`ctx.AddPanel` 返回 handle。
  - 断言：
    1. Manifest/locales：导出、toml 版本 0.2.0/id/contract/capability/entry；locales key 与占位符一致；`init.js` 无 import/export。
    2. 注册：`panels.has("projects")`；无 `slots`/`popovers` 注册；panel 属性 `id/title/description/icon/width/order/mobile` 符合；命令 `open` `requiresSession` 且执行 `Layout.TogglePanel("projects")`；不请求 `Popover` 服务（`GetService("Popover")` 不应被调用）。
    3. 初始加载：renderPanel → 调度 `state` 调用，参数 `{ sessionID: "ses_gui" }`，options `{ server: "local", directory }`；loading 文案；resolve 后显示项目、当前会话项目标记、目录与备注、按钮。
    4. 空项目 & 未归属提示：`state` 返回 `{projects: [], currentProjectID: null}` → 显示空态、当前会话未归属提示（含当前目录路径）、新建项目按钮。
    5. 新建项目流程：点 `new-project` → 渲染 field 并设空文本；输入名称提交（onSubmit 或创建按钮）→ RPC `createProject` `{sessionID, name}`；成功后渲染返回项目；失败 `duplicate_name` 显示本地化错误 `error.duplicateName` 且保留表单；`invalid_name` 类似。
    6. 重命名流程：点 `rename-project` → field 预填原名；提交 → RPC `renameProject`；失败 `project_not_found` 显示本地化错误。
    7. 删除项目流程：点 `delete-project` → 显示确认文案；取消不调 RPC；确认调 `deleteProject` 并更新列表。
    8. 添加目录：点 `add-directory` → `PickDirectoryAsync({title})`；选中路径 → RPC `addDirectory` `{sessionID, projectID, path}`；取消选择器不发 RPC 无错误；选择器抛错显示 `actionError` 本地化/消息。
    9. 编辑备注：点 `edit-note` → field 预填备注；提交 → RPC `addDirectory` 带 `description`；空文本可提交；成功更新显示；失败显示错误。
    10. 移除目录：点 `remove-directory` → 确认块；确认调 `removeDirectory`；取消不调。
    11. 当前会话标记变化：`currentProjectID` 从服务端返回；显示「当前」与 `session.using`；切换 session（props.sessionId 变化）触发重新加载并重置状态；`onFocus` 重新读取。
    12. 加载失败重试：首次 `state` 返回错误 → 显示 load-error 与重试按钮；重试成功显示项目；操作失败保留列表并显示 action-error；`RpcAsync` reject 也显示错误。
    13. 防过期响应：第一次加载挂起时触发刷新/操作，旧响应晚到不覆盖新状态（用 deferred promise 测试）。
  - 保留基础错误/翻译 helper 测试风格。

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/gui.test.ts`
Expected: FAIL（仍是旧 header/popover 实现）。

- [ ] **Step 3: 实现** `gui/init.js`、`gui/plugin.toml`、`gui/locales/zh.json`、`gui/locales/en.json`。

- [ ] **Step 4: 运行测试与类型检查**

Run: `bun test test/gui.test.ts`、`bunx tsc --noEmit`
Expected: 全部 PASS（`tsc` 不检查 CommonJS GUI 源码，但需通过整体类型检查）。

- [ ] **Step 5: 提交**

```bash
git add gui/init.js gui/plugin.toml gui/locales/zh.json gui/locales/en.json test/gui.test.ts
git commit -m "feat: replace session popover with project directories side panel"
```

---

### Task 4: 文档、打包信息与交付同步

**Files:**
- Modify: `README.md`
- Modify: `package.json`
- Verify: 全量测试与类型检查
- Sync: `~/.config/opencode/plugins/opencode-multi-root`（`index.ts`、`src/`、`gui/`、`package.json`、`README.md`；不复制 `node_modules`、`test/`、`docs/`）

**Interfaces:**
- Consumes: Task 1-3 的最终行为与 RPC/GUI。
- Produces: 更新后的使用文档与已同步到本机全局插件目录的可运行插件。

- [ ] **Step 1: 更新 `README.md`**
  - 描述改为项目化：右侧面板（项目目录）管理项目与带备注目录；会话按主目录前缀自动匹配项目、最具体优先；自动注入 `<additional_directories>` 与 `external_directory` allow；权限回收；旧会话级数据忽略。
  - 面板操作说明（新建/重命名/删除项目、添加目录、编辑备注、移除、当前会话标记、刷新、命令入口）。
  - 匹配规则、数据存储（`projects` storage key 结构）、`opencode.multiRoot.applied` 说明、RPC 表（6 方法）、错误列表、权限与配置示例（移除 add_directory/remove_directory 权限项，只留 external_directory）。
  - 已知限制（移除非目标内容）；开发与测试命令、代码结构（`src/projects.ts` 等）。
- [ ] **Step 2: 更新 `package.json`**
  - version `0.2.0`；description 改为项目化描述；其余 exports/files/scripts 保持。
- [ ] **Step 3: 全量验证**

Run: `bun test`、`bunx tsc --noEmit`
Expected: 所有测试 PASS、无类型错误。

- [ ] **Step 4: 同步到全局插件目录**
  - 复制 `index.ts`、`src/`、`gui/`、`package.json`、`README.md` 到 `C:\Users\duanq\.config\opencode\plugins\opencode-multi-root`（覆盖旧文件，删除目标中已不存在的旧文件如需保持整洁）。确认目标文件内容与仓库一致（例如 `gui/init.js`、`index.ts`、`src/projects.ts` 存在且哈希一致）。
- [ ] **Step 5: 提交**

```bash
git add README.md package.json
git commit -m "docs: document project-based directories and update package metadata"
```
