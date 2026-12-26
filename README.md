# opencode-multi-root

让单个 OpenCode 会话在主工作目录之外，再感知、读取、搜索和修改其他仓库或目录。

插件 ID：`opencode.multi-root`

## 它能做什么

- 会话右上角提供“附加目录”按钮（在“扩展”/会话详情按钮旁），打开弹层即可查看、添加、编辑备注和移除当前会话的附加目录。
- 在对话中按需把另一个目录加入当前会话（`add_directory` 工具）。
- 把附加目录持久化到该会话的 metadata（`opencode.multiRoot.directories`），刷新页面或继续对话后仍然有效。
- 通过 `context`、`compaction`、`generate` 三个 hook 向系统提示注入 `<additional_directories>`，告诉模型有哪些目录可用以及如何使用。
- 为该目录写入 `external_directory` 的 allow 权限规则，使 OpenCode 自身的外部目录权限检查放行该目录。
- 从会话移除附加目录（`remove_directory` 工具或弹层），并清理对应授权。
- 子会话和 fork 会继承父会话的附加目录与权限；每个会话的附加目录互相独立。

## 安装

要求：OpenCode V2（已在 2.6.7 验证）。

### 方式一：复制到 OpenCode 全局插件目录（推荐）

OpenCode 会自动发现 `~/.config/opencode/plugins` 下的本地插件目录，无需修改 `opencode.json`：

1. 复制 `index.ts`、`src/`、`gui/`、`package.json`、`README.md` 到例如：

   `C:/Users/<你>/.config/opencode/plugins/opencode-multi-root`

2. 重启 OpenCode 会话或服务。Desktop 首次发现该插件的界面部分时会弹出启用授权（显示来源与 `server-write` 能力），点击启用后才会显示“附加目录”按钮；修改 `gui/` 下文件后 Desktop 会再次询问。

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

### 会话界面

在任意会话顶部，点击“扩展”按钮旁的文件夹图标（tooltip“附加目录”），会打开 280px 宽的附加目录弹层：

- 列出当前会话的附加目录：路径、备注，以及“编辑备注”和“移除”按钮。
- “添加目录…”打开系统文件夹选择器，选中后立即加入当前会话；重复选择同一目录不会产生重复条目。
- 编辑备注支持内联输入并保存（留空即清除备注）；按 Enter 或点击“保存”提交，点击“取消”放弃。
- “移除”需要一次行内确认，文案会提示仅撤销当前会话的访问授权，不会删除磁盘上的文件。
- 空态、加载中、请求失败都会显示在弹层内；失败后可重试加载或继续操作。
- 每次打开弹层都会重新读取会话的最新列表；切换会话时弹层自动关闭。
- 界面中的增删改通过服务端插件 RPC 直接写入会话 metadata 与权限规则，不再弹出 `add_directory` / `remove_directory` 权限确认。

界面文案提供中文与英文（跟随 Desktop 界面语言）。界面代码位于 `gui/`，通过服务端 RPC（ID `opencode.multi-root`，方法 `list` / `add` / `remove`）复用插件核心逻辑。

### 对话工具

直接用自然语言告诉模型，例如：

- “把 `../other` 这个仓库加入当前会话，它是后端服务”
- “把 `D:/work/frontend` 加进来”
- “把 `../other` 从当前会话移除”

模型会调用 `add_directory` / `remove_directory`。`add_directory` 支持：

- 绝对路径
- 相对主工作目录的路径
- 以 `~` 开头的路径
- 可选的 `description`（简短说明目录内容；传空字符串可清除已有描述）

主工作目录会被自动识别并跳过；文件、不存在的路径和含 `*`/`?` 的路径会被拒绝。重复添加同一目录是幂等的，只会更新描述，不会产生重复条目。符号链接会同时记录字面路径和真实路径。

### 加入目录后如何操作文件

- `read`、`edit`、`write`、`patch`：使用新根目录下的**绝对路径**，不要基于主目录拼相对路径。
- `glob`、`grep`：把 `path` 设为该根的绝对路径或其中的路径。
- `shell`：默认工作目录仍然是主工作目录；需要进入附加目录时传 `workdir`，或使用 `cd "<root>" && ...`。

## 权限

模型调用 `add_directory` 前会执行 `add_directory` 权限检查，调用 `remove_directory` 前会执行 `remove_directory` 权限检查；读取/修改附加目录则使用 OpenCode 内置的 `external_directory` 权限。

在会话界面（弹层）中主动添加、编辑备注或移除目录属于用户直接操作，通过 RPC 完成，不再额外弹出上述权限确认（仍会同步写入/清理 `external_directory` 的 allow 规则）。

OpenCode 默认代理的权限是允许所有工具，因此不加配置时添加/移除目录和外部读取不会弹确认。若希望模型调用这些工具时需要确认，可在 `opencode.json` 顶层配置：

```json
{
  "permissions": [
    { "action": "add_directory", "resource": "*", "effect": "ask" },
    { "action": "remove_directory", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "ask" }
  ]
}
```

配置后的行为（已验证）：

- 模型调用 `add_directory` 时会弹出权限请求，显示将添加的目录和描述。
- 允许添加后，插件会在该会话写入对应根目录的 `external_directory` allow 规则；此后读取该目录不再弹 `external_directory` 确认，未添加的外部目录仍会询问。
- 移除目录后授权同步删除；再次读取该外部目录会重新触发 `external_directory` 请求。
- 设为 `deny` 的 `add_directory` / `remove_directory` 会让对应工具不可用。

同一规则使用 last-match-wins，插件写入的授权位于会话规则前部，你之后在会话上设置的规则仍可覆盖它。

## 持久化与作用域

- 附加目录存放在会话 metadata 的 `opencode.multiRoot.directories` 字段，每个元素形如 `{ "path": "...", "realPath": "...", "description": "..." }`（`realPath` 仅在真实路径与字面路径不同时出现，`description` 可省略）。
- 对应权限规则写回会话的 `permissions`，形态为 `{ "action": "external_directory", "resource": "<root>/*", "effect": "allow" }`。
- 添加、更新、移除目录时只改这两处，会话的其他 metadata 和其他权限规则保持不变。
- 子会话和 fork 继承父会话的 metadata 与权限；hook 会检查并补齐缺失的权限规则。
- 模型工具与界面 RPC 共用同一把按会话锁，并发的目录修改会串行执行，避免互相覆盖。

### 服务端 RPC

服务端插件注册 RPC `opencode.multi-root`（`events` 为空）：

| 方法 | 输入 | 输出 | 说明 |
|---|---|---|---|
| `list` | `{ sessionID }` | `{ directories }` | 返回当前会话的附加目录列表（`{ path, realPath?, description? }`）。 |
| `add` | `{ sessionID, path, description? }` | `{ path, added, updated, directories }` | 添加目录；已存在时幂等或更新备注（传空字符串清除备注）。 |
| `remove` | `{ sessionID, path }` | `{ path, directories }` | 移除目录并清理对应权限规则；磁盘上已不存在的目录也可移除。 |

声明错误：`session_not_found`、`invalid_path`、`primary_directory`、`not_found`、`failed`（`data` 为 `null`，错误消息在 `message` 中）。界面调用时会把请求限定到会话所属的服务器与目录（`ServerRequestOptions` 的 `server` 与 `directory`）。

## 已知限制

- 只扩展文件工具的访问范围；文件树、`@` 搜索索引、LSP、VCS 和 snapshot 仍以主工作目录为主。
- `shell` 的默认 cwd 不会改变，需要显式 `workdir` 或 `cd`。
- 插件不替代 OpenCode 的权限系统：如果代理本身允许访问所有文件，模型仍可读取未加入会话的外部路径；需要严格隔离时请配置上面的 `external_directory` 询问或拒绝规则。
- 暂不支持在配置中预设“固定默认仓库”；附加目录按会话显式添加。
- 附加目录中的文件变更监听与热重载未做跨根整合。

## 开发与测试

```powershell
bun test
bunx tsc --noEmit
```

代码结构：

- `index.ts`：插件入口、工具注册、session hooks、RPC 定义与注册（`opencode.multi-root`）、按会话串行队列与共用的添加/移除核心逻辑。
- `src/directories.ts`：路径解析、metadata 读写与规范化、权限规则合并、系统提示格式化。
- `gui/plugin.toml`：Desktop 界面插件清单（`id = "multi-root"`，`contract = "1.22"`，`capabilities = ["server-write"]`）。
- `gui/init.js`：会话顶部按钮与附加目录弹层（CommonJS，Psychoscript 窗口半）。
- `gui/locales/zh.json`、`gui/locales/en.json`：界面文案。
- `test/`：单元测试、基于 mock ctx 的插件/RPC 集成测试，以及用 mock 宿主执行的界面逻辑测试。
