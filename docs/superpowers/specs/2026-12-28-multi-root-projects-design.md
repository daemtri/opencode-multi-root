# opencode-multi-root 项目化重构设计

日期：2026-12-28
状态：已确认

## 目标

把插件从“每个会话单独维护附加目录 + 会话顶部按钮弹层”重构为：

1. 移除会话顶部（聊天框右上角）的按钮与弹层。
2. 改为会话右侧侧边面板（`ctx.AddPanel`）。
3. 目录配置升级为“项目”：项目有名称，项目内可添加若干目录并分别备注。
4. 每个会话自动检测所属项目（按会话主工作目录匹配），自动注入附加目录与权限，达到原有上下文注入效果。

已确认的决策：

- 会话归属规则：项目内任意目录前缀匹配；多个项目命中时取匹配路径最长（最具体）的项目。
- `add_directory` / `remove_directory` 对话工具移除；目录与备注只在右侧面板维护。
- 旧的会话级数据（`opencode.multiRoot.directories` 与旧授权规则）忽略，不迁移、不修改。
- 采用服务端插件存储（`ctx.storage`）作为唯一数据源，每次请求动态匹配项目，不在会话里保存“归属项目”。

## 方案对比

- **A（采用）服务端插件存储 + 动态匹配**：项目数据存服务端 `ctx.storage`，是唯一数据源。面板通过 RPC 读写；每次构建上下文时按会话主目录实时匹配项目并注入。新会话、子会话、fork 自动生效；项目改动对相关会话的下一次请求立即生效。
- B 会话归属快照：首次命中时写入会话 metadata。省去每次匹配，但修改项目后旧会话不同步，清理复杂。
- C 存 Desktop Store：GUI 方便，但服务端插件和 TUI 读不到，无法注入上下文。

## 数据模型与存储

服务端 `ctx.storage` 单 key `projects`：

```json
{
  "version": 1,
  "projects": [
    {
      "id": "uuid",
      "name": "项目名称",
      "directories": [
        { "path": "D:/work/web", "realPath": "D:/work/web", "description": "前端" }
      ]
    }
  ]
}
```

- `Project = { id, name, directories }`；`DirectoryEntry = { path, realPath?, description? }`。
- 项目名：去首尾空白、合并连续空白；不能为空；不能与已有项目重名（去空白后不区分大小写比较）。重名返回 `duplicate_name`。
- 目录沿用现有规则：解析绝对路径（支持相对会话主目录、`~`）、校验存在且为目录、记录真实路径（与字面路径不同才存）、备注可选且空字符串清除备注。
- 同一目录（字面路径或真实路径任一相同）不能同时属于两个项目，返回 `directory_in_use`；同一项目内重复添加幂等，只更新备注。
- 项目列表顺序保持创建顺序；`id` 使用稳定随机 ID（`crypto.randomUUID()`）。
- 读取时容错：忽略结构不合法的项目/目录，不抛错。
- 所有写操作（创建/重命名/删除项目、增删改目录）通过插件级串行队列执行，避免并发读改写覆盖；读取不需要锁。

## 自动匹配与注入

### 匹配

- 输入：会话的 `location.directory`（字面路径 + 可解析时的真实路径）、项目列表。
- 项目内每个目录的 `path` 与 `realPath` 都作为候选。会话主目录等于候选目录，或位于候选目录之下（按规范化 `pathKey` 做 `/` 前缀比较，Windows 不区分大小写），即命中该目录所在项目。
- 多个命中时选择匹配目录路径最长的那个；仍并列时取项目列表靠前的项目。每个会话最多归属一个项目。
- 匹配纯函数放在 `src/projects.ts`，由 hook 与 RPC 共用。

### 注入目录

- 命中项目的全部目录中，排除与会话主目录“完全相同”（任一身份 key 相等）的目录；若会话目录位于某项目目录的子目录内，该上级目录仍作为附加目录注入。
- 命中项目但无附加目录时不注入；未命中任何项目时不注入。

### Hook 行为（`context` / `compaction` / `generate`）

1. 在会话锁内读取会话；失败则跳过。
2. 读取项目列表并匹配。
3. 计算注入目录列表 `next`。
4. 读取会话 metadata 中的 `opencode.multiRoot.applied`（本插件上次注入的目录列表，仅作记录）。若 `previous` 与 `next` 不同：
   - 用现有 `reconcilePermissions` 逻辑移除上次由本插件写入的 `external_directory` allow 规则并加入 `next` 的规则；保留会话其他权限规则。
   - 更新会话 metadata 中的 `opencode.multiRoot.applied`；`next` 为空时删除该 key。
   - 仅在有变化时调用 `ctx.session.update`，失败不阻断请求。
5. 若 `next` 非空，向 `event.system` 追加 `<additional_directories>` 文本块：写明所属项目名、目录路径与备注，并沿用现有使用说明（read/edit/write/patch 用绝对路径；glob/grep 设 `path`；shell 传 `workdir` 或 `cd`；默认 shell cwd 不变；把这些根视为当前请求范围）。
6. 旧的 `opencode.multiRoot.directories` 与旧授权不读取、不修改。

## 服务端 RPC（id：`opencode.multi-root`，events 为空）

所有方法都带 `sessionID`，用于读取会话主目录（解析相对路径）并按同一匹配逻辑计算 `currentProjectID`。

| 方法 | 输入 | 输出 |
|---|---|---|
| `state` | `{ sessionID }` | `{ projects, currentProjectID }` |
| `createProject` | `{ sessionID, name }` | `{ project, projects, currentProjectID }` |
| `renameProject` | `{ sessionID, projectID, name }` | `{ project, projects, currentProjectID }` |
| `deleteProject` | `{ sessionID, projectID }` | `{ projects, currentProjectID }` |
| `addDirectory` | `{ sessionID, projectID, path, description? }` | `{ path, added, updated, project, projects, currentProjectID }` |
| `removeDirectory` | `{ sessionID, projectID, path }` | `{ path, project, projects, currentProjectID }` |

错误声明（`data` 为 `null`，消息在 `message`）：`session_not_found`、`project_not_found`、`duplicate_name`、`directory_in_use`、`invalid_name`、`invalid_path`、`not_found`（目录不在项目中/无目录可删）、`failed`。

行为细节：

- `createProject`：创建空项目。
- `renameProject`：改项目名，校验规则同创建。
- `deleteProject`：删除项目配置，不影响磁盘文件。
- `addDirectory`：对已存在目录更新备注（`description` 空字符串清除）；新目录追加并记录 `added: true`；已存在且备注未变 `added/updated` 均为 false。
- `removeDirectory`：按身份 key 匹配移除；磁盘上已不存在的目录也可移除。
- 相关会话下次请求时由 hook 自动回收旧权限。

## 右侧侧边面板（GUI）

- 移除 `session.header` 槽位按钮和 Popover 注册，不再依赖 Popover 服务。
- 注册 `ctx.AddPanel`：
  - id：`projects`
  - 标题：中文「项目目录」/ 英文 “Project directories”
  - 描述：按项目把附加目录自动注入属于该项目的会话
  - 图标：`folder`
  - 宽度：380；窄屏使用 `mobile: { kind: "drawer", ... }`
  - `render(view, props)` 使用 `props.sessionId`、`props.directory`、`props.width`、`props.height`、`props.active`
- 注册命令：`id: "open"`，标题「项目目录: 打开面板」，`requiresSession: true`，执行 `Layout.TogglePanel("projects")`（不设默认快捷键，不加斜杠命令）。
- 面板内容（全局项目列表 + 当前会话状态）：
  - 顶部：标题 + 刷新按钮 +「新建项目」。
  - 会话状态条：命中时显示「当前会话自动使用：<项目名>」；未命中时显示未归属提示，并展示当前会话目录路径及说明（将该目录或其上级目录加入项目后会自动命中）。
  - 新建项目：内联输入框（Enter 提交）+ 创建/取消。
  - 项目卡片：
    - 项目名（截断，tooltip 完整名）、当前会话命中标记「当前」、重命名、删除（内联确认：只删项目配置，不删磁盘文件）。
    - 目录列表：路径（mono、截断、tooltip、可选中）、备注（无备注显示占位弱化文本）、编辑备注（内联输入 + 保存/取消，Enter 提交）、移除（内联确认，说明仅从项目移除、不影响磁盘文件）。
    - 「添加目录…」打开系统文件夹选择器，选中后加入项目；重复选同一目录不产生重复条目。
    - 目录空态提示。
  - 全局状态：加载中、加载失败（可重试）、操作失败错误条、空项目提示；操作进行中禁用相关按钮并显示 loading；使用 `loadSeq` / `opSeq` 防止过期响应覆盖；切换会话或面板获得焦点时重新读取；每次操作成功后使用返回的最新 `projects` / `currentProjectID`。
- 界面文案：`gui/locales/zh.json`、`gui/locales/en.json` 同步更新。
- `gui/plugin.toml`：保持 `id = "multi-root"`、`capabilities = ["server-write"]`、`contract = "1.22"`，版本升到 `0.2.0`，名称/描述更新为项目目录面板。

## 代码结构变更

- `index.ts`：插件入口。只注册 hooks、RPC 与启动逻辑；删除工具注册、旧会话级逻辑、Popover 相关代码。
- `src/projects.ts`（新增）：项目数据模型、存储读写与规范化、项目/目录校验、会话匹配、注入目录计算、错误类型。
- `src/directories.ts`：保留路径解析/定位、身份 key、权限规则与合并、系统提示格式化；适配项目名与备注；移除旧 metadata key 的读写逻辑（改为新的 applied key 辅助函数）。
- `gui/init.js`：重写为右侧面板；无 header slot、无 popover。
- `gui/locales/zh.json`、`gui/locales/en.json`：新文案。
- `README.md`：更新安装、面板使用、项目匹配规则、存储与 RPC、权限、已知限制、开发测试说明。
- `test/`：重写/补充测试。

## 测试范围

- `projects` 单元测试：存储规范化与容错、名称校验与重名、目录去重与跨项目占用、前缀匹配（精确、子目录、Windows 大小写/斜杠、真实路径）、最具体优先、并列回退、注入目录排除主目录。
- 插件集成测试（mock ctx 含 storage）：三类 hook 注入内容与权限补齐、项目变化后旧权限回收与 applied 清理、未命中时清理、旧 metadata 不被触碰、无附加目录不注入、旧工具不再注册、RPC 全部方法与错误、并发写串行化。
- GUI 测试（mock 宿主）：断言注册的是 Panel 而非 session.header slot/Popover；面板加载、空态、错误重试、新建/重命名/删除项目、添加/编辑备注/移除目录、当前会话标记、请求参数与响应处理、i18n 文案完整。
- 运行 `bun test` 与 `bunx tsc --noEmit`。

## 交付

- 通过测试与类型检查后，将 `index.ts`、`src/`、`gui/`、`package.json`、`README.md` 同步到 `~/.config/opencode/plugins/opencode-multi-root`，供 Desktop 重新授权后使用。

## 非目标 / 已知限制

- 不改动 OpenCode 文件树、搜索索引、LSP、VCS、snapshot 的主目录行为。
- 不修改 `shell` 默认 cwd。
- 不迁移旧会话级附加目录。
- 不做项目级“手动指定会话归属”；归属完全由主工作目录自动匹配决定。
- 一个目录不能同时归属多个项目（嵌套目录可分别属于不同项目，按最长前缀匹配）。
