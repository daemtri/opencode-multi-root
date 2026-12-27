# opencode-multi-root

让 OpenCode 按“项目”管理附加目录：在右侧「项目目录」面板里新建项目、添加目录并写备注；属于该项目的会话会自动获得这些目录的上下文注入与访问权限。

插件 ID：`opencode.multi-root`

## 它能做什么

- 在会话右侧侧边面板提供「项目目录」：管理项目（名称 + 带备注的目录），查看当前会话自动命中的项目。
- 每个会话按主工作目录自动检测所属项目，无需逐会话配置。
- 自动把命中项目的附加目录通过 `context`、`compaction`、`generate` 三个 hook 注入 `<additional_directories>` 系统提示，写明项目名、目录路径和备注。
- 自动为注入目录写入 `external_directory` 的 allow 规则；目录从项目移除或项目删除后，下次请求自动回收旧授权。
- 项目数据保存在服务端插件的持久化存储中，面板与服务端 hook 共用同一份数据；修改项目后相关会话的下一次请求立即生效。
- 新会话、子会话和 fork 按各自的主工作目录自动匹配项目；不在项目目录下的会话不注入任何内容。

## 安装

要求：OpenCode V2（已在 2.6.7 验证）。

### 方式一：复制到 OpenCode 全局插件目录（推荐）

OpenCode 会自动发现 `~/.config/opencode/plugins` 下的本地插件目录，无需修改 `opencode.json`：

1. 复制 `index.ts`、`src/`、`gui/`、`package.json`、`README.md` 到例如：

   `C:/Users/<你>/.config/opencode/plugins/opencode-multi-root`

2. 重启 OpenCode 会话或服务。Desktop 首次发现该插件的界面部分时会弹出启用授权（显示来源与 `server-write` 能力），点击启用后才会显示「项目目录」面板；修改 `gui/` 下文件后 Desktop 会再次询问。

不需要复制 `node_modules`：运行时的 `effect` 与 `@opencode/plugin` 由 OpenCode 提供。`package.json` 中的 `"./gui-experimental": "./gui/plugin.toml"` 让 Desktop 从本地插件目录读取界面入口，`files` 也已包含 `gui`。

### 方式二：直接引用其他位置的插件目录

开发时可以不复制文件，在 `opencode.json` 的 `plugins` 数组中加入插件目录的绝对路径：

```json
{
  "plugins": [
    "D:/Workspace/opencode-multi-root"
  ]
}
```

同一个插件不要既放在 `~/.config/opencode/plugins` 下又写进 `plugins` 数组，否则会被重复加载。

修改配置后重启 OpenCode 会话或服务。插件加载后，服务日志会出现 `loading plugin`；`opencode plugin list` 或插件列表中可见 `opencode.multi-root`（应只出现一次）。

## 使用

### 项目目录面板

在会话右侧侧边区域打开「项目目录」面板（可从侧边面板的 `+`/启动器选择，或通过命令面板执行「项目目录: 打开面板」）。面板管理的是全局项目列表，并会标出当前会话自动命中的项目：

- 顶部：标题、刷新按钮和「新建项目」按钮；刷新会重新读取最新项目列表和当前会话命中状态。
- 会话状态条：命中时显示「当前会话自动使用项目：<项目名>」；未命中时显示提示和当前会话目录路径，说明把该目录或其上级目录加入某个项目后即可自动命中。
- 新建项目：点击「新建项目」后在列表顶部内联输入项目名，按 Enter 或点击「创建」提交；名称为空或重名会显示错误。
- 项目卡片：
  - 项目名旁有「当前」标记时表示当前会话自动命中该项目。
  - 重命名：点击铅笔按钮内联编辑项目名，保存或取消。
  - 删除：点击垃圾桶按钮后需内联确认；只删除项目配置，不会删除磁盘上的文件。
  - 目录列表：显示目录路径和备注；可点击铅笔按钮编辑备注（留空保存即清除备注），点击垃圾桶按钮并内联确认后从项目移除（不影响磁盘文件）。
  - 「添加目录…」打开系统文件夹选择器，选中后加入该项目；重复选择同一目录不会产生重复条目。
- 同一个目录（按字面路径或真实路径判断）不能同时属于两个项目；同一项目内重复添加只会更新备注。
- 没有项目、项目没有目录、加载失败（可重试）和操作失败都会显示对应提示；操作进行中会禁用相关按钮并显示加载状态。
- 面板文案提供中文与英文（跟随 Desktop 界面语言）。界面代码位于 `gui/`，通过服务端 RPC（ID `opencode.multi-root`）读写项目。

### 自动匹配与会话注入

会话归属完全由会话主工作目录（`session.location.directory`）决定：

- 项目内的任意目录只要等于会话主目录，或是会话主目录的上级目录，该项目就会命中。
- 多个项目同时命中时，选择匹配目录路径最长（最具体）的项目；仍并列时取项目列表中靠前的项目。每个会话最多归属一个项目。
- 命中项目后，注入该项目的全部目录，但排除与会话主目录完全相同的条目。例如：
  - 项目 `Shop` 有目录 `D:/work/web`（前端）和 `D:/work/api`（后端）。
  - 会话主目录为 `D:/work/web` → 只注入 `D:/work/api`。
  - 会话主目录为 `D:/work/web/packages/ui` → 注入 `D:/work/web` 与 `D:/work/api`。
- 父目录不要写成兄弟目录的前缀：`D:/work/web` 不会匹配会话目录 `D:/work/web2`（按路径分隔符边界匹配，Windows 下不区分大小写和斜杠风格）。
- 没有命中项目或没有可注入目录时不注入系统提示。
- 注入的系统提示包含项目名、会话主目录、目录路径与备注，以及使用说明：
  - `read`、`edit`、`write`、`patch` 使用附加目录下的**绝对路径**。
  - `glob`、`grep` 把 `path` 设为该根目录或其中路径。
  - `shell` 默认工作目录仍是主工作目录；需要进入附加目录时传 `workdir`，或使用 `cd "<root>" && ...`。
  - 把这些根目录视为当前请求范围的一部分。
- 原先通过对话工具 `add_directory` / `remove_directory` 逐会话增删目录的能力已移除；目录与备注统一在面板维护。

## 权限

目录配置不再放在会话里；读取/修改附加目录使用 OpenCode 内置的 `external_directory` 权限。插件在每次注入时自动为当前注入目录写入 allow 规则（位于会话权限列表前部，之后你在会话上设置的规则仍可按 last-match-wins 覆盖它）。

OpenCode 默认代理允许所有工具，因此不加配置时外部读取不会弹确认。若希望模型访问附加目录前需要确认，可在 `opencode.json` 顶层配置：

```json
{
  "permissions": [
    { "action": "external_directory", "resource": "*", "effect": "ask" }
  ]
}
```

配置后的行为：

- 命中项目的会话在模型发起请求时，插件会写入对应附加目录的 `external_directory` allow 规则；允许后读取该目录不再弹 `external_directory` 确认，未加入项目的其他外部目录仍会询问。
- 从项目移除目录、删除项目或会话不再命中项目后，下一次请求时 hook 会回收上次由本插件写入的旧 allow 规则（依据会话 metadata 中记录的 `opencode.multiRoot.applied`），保留会话自定义的其他权限规则。
- 设为 `deny` 的 `external_directory` 规则仍然有效；插件写入的 allow 规则位于前部，会话上的自定义规则可覆盖它。

## 持久化与作用域

- 项目列表保存在服务端插件持久化存储（`ctx.storage`）的 `projects` key 中：

  ```json
  {
    "version": 1,
    "projects": [
      {
        "id": "uuid",
        "name": "Shop",
        "directories": [
          { "path": "D:/work/web", "description": "前端" },
          { "path": "D:/work/api", "description": "后端" }
        ]
      }
    ]
  }
  ```

  目录元素还可能在 `realPath` 与 `path` 不同时包含 `realPath`；`description` 可省略。项目列表顺序即创建顺序，`id` 为稳定的随机 UUID。

- 会话 metadata 中的 `opencode.multiRoot.applied` 仅记录上次注入的目录列表，用于权限回收，不是用户配置。
- 旧的会话级 metadata key `opencode.multiRoot.directories` 和旧授权规则不读取、不修改、不迁移。
- 子会话和 fork 按自身主工作目录匹配项目；命中后会补齐或回收相应的会话权限规则。
- 所有 RPC 写操作通过插件级串行队列执行，避免并发修改互相覆盖；hook 对同一会话的 session 更新按会话串行。
- 项目列表按 OpenCode 服务的插件存储保存，不同服务之间不自动同步。

### 服务端 RPC

服务端插件注册 RPC `opencode.multi-root`（`events` 为空）。所有方法都带 `sessionID`，服务端用它读取会话主目录、解析相对路径，并按与 hook 相同的匹配逻辑返回 `currentProjectID`（未命中为 `null`）。

| 方法 | 输入 | 输出 |
|---|---|---|
| `state` | `{ sessionID }` | `{ projects, currentProjectID }` |
| `createProject` | `{ sessionID, name }` | `{ project, projects, currentProjectID }` |
| `renameProject` | `{ sessionID, projectID, name }` | `{ project, projects, currentProjectID }` |
| `deleteProject` | `{ sessionID, projectID }` | `{ projects, currentProjectID }` |
| `addDirectory` | `{ sessionID, projectID, path, description? }` | `{ path, added, updated, project, projects, currentProjectID }` |
| `removeDirectory` | `{ sessionID, projectID, path }` | `{ path, project, projects, currentProjectID }` |

说明：

- `createProject` / `renameProject`：项目名去除首尾空白并合并连续空白；不能为空，也不区分大小写重名。
- `addDirectory`：`path` 支持绝对路径、相对会话主目录的路径、`~/` 路径；目标必须是存在的目录。目录已在本项目时幂等更新备注：不传 `description` 保留原备注，空字符串清除备注，其它值替换备注；目录已在其他项目时返回 `directory_in_use`。加入了会话主目录所在目录后 `currentProjectID` 会同步变化。
- `removeDirectory`：磁盘上已不存在的已存目录仍可移除；返回被移除目录在配置中的路径。

声明错误（`data` 为 `null`，消息在 `message` 中）：`session_not_found`、`project_not_found`、`duplicate_name`、`directory_in_use`、`invalid_name`、`invalid_path`、`not_found`、`failed`。界面调用时会把请求限定到会话所属的服务器与目录（`ServerRequestOptions` 的 `server` 与 `directory`）。

## 已知限制

- 只扩展文件工具的访问范围；文件树、`@` 搜索索引、LSP、VCS 和 snapshot 仍以主工作目录为主。
- `shell` 的默认工作目录不会改变，需要显式 `workdir` 或 `cd`。
- 插件不替代 OpenCode 的权限系统：如果代理本身允许访问所有文件，模型仍可读取未加入任何项目的外部路径；需要严格隔离时请配置上面的 `external_directory` 询问或拒绝规则。
- 不做项目级的“手动指定会话归属”：会话归属完全由主工作目录自动匹配决定；同一个目录不能同时属于多个项目（嵌套目录可属于不同项目，按最长前缀匹配）。
- 旧版本按会话保存的附加目录数据不会迁移。
- 附加目录中的文件变更监听与热重载未做跨根整合。

## 开发与测试

```powershell
bun test
bunx tsc --noEmit
```

代码结构：

- `index.ts`：插件入口。注册 `context` / `compaction` / `generate` hooks、项目存储读写、按会话/插件级串行队列、RPC `opencode.multi-root`（`state` / `createProject` / `renameProject` / `deleteProject` / `addDirectory` / `removeDirectory`）。
- `src/projects.ts`：项目数据模型、存储规范化与序列化、项目名校验辅助、会话目录匹配、注入目录计算、`opencode.multiRoot.applied` metadata 辅助与系统提示格式化。
- `src/directories.ts`：路径解析与定位、目录条目规范化与去重、权限规则合并、会话目录身份 key。
- `gui/plugin.toml`：Desktop 界面插件清单（`id = "multi-root"`，`contract = "1.22"`，`capabilities = ["server-write"]`，版本 `0.2.0`）。
- `gui/init.js`：右侧「项目目录」侧边面板与打开面板命令（CommonJS，Psychoscript 窗口半）。
- `gui/locales/zh.json`、`gui/locales/en.json`：界面文案。
- `test/`：项目模型单元测试、基于 mock ctx 的插件/RPC 集成测试，以及用 mock 宿主执行的面板界面测试。
