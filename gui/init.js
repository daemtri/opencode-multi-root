// Session header button and popover for opencode.multi-root: lists, adds, edits notes for,
// and removes the current session's additional directories through the server plugin RPC.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "opencode.multi-root";
const POPOVER_ID = "directories";
const TRIGGER_KEY = "multi-root-trigger";
// Desktop's session header keeps this anchor at its end (Shared with the built-in details popover).
const ANCHOR_KEY = "session-header-anchor";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Popover = ctx.GetService("Popover");
    const Workspace = ctx.GetService("Workspace");

    const changed = ctx.CreateSignal();
    const editor = ctx.CreateEditor();

    let disposed = false;
    const state = {
        sessionId: null,
        directories: [],
        loaded: false,
        loadingList: false,
        loadError: null,
        actionError: null,
        pending: null,
        pendingPath: null,
        editingPath: null,
        confirmingPath: null,
        loadSeq: 0,
        opSeq: 0,
    };

    function redraw() {
        if (!disposed) {
            changed.Fire();
        }
    }

    ctx.Disposing.Connect(() => {
        disposed = true;
        state.loadSeq += 1;
        state.opSeq += 1;
    });

    Sessions.RoutedChanged.Connect(() => {
        if (!disposed && Popover.IsOpen(POPOVER_ID)) {
            Popover.Close();
        }
    });

    function serverOptions(session) {
        const options = {};
        if (session.serverId) {
            options.server = session.serverId;
        }
        if (session.directory) {
            options.directory = session.directory;
        }
        return Object.keys(options).length > 0 ? options : undefined;
    }

    function errorInfo(res) {
        if (res && typeof res === "object") {
            const body = res.json;
            let type = "";
            if (body && typeof body === "object") {
                if (typeof body.type === "string") {
                    type = body.type;
                }
                if (typeof body.message === "string" && body.message !== "") {
                    return { type: type, message: body.message };
                }
                const nested = body.error;
                if (nested && typeof nested === "object" && typeof nested.message === "string" && nested.message !== "") {
                    return { type: type, message: nested.message };
                }
                if (typeof nested === "string" && nested !== "") {
                    return { type: type, message: nested };
                }
            }
            if (res.error instanceof Error && res.error.message) {
                return { type: type, message: res.error.message };
            }
            if (typeof res.error === "string" && res.error !== "") {
                return { type: type, message: res.error };
            }
            if (typeof res.text === "string" && res.text.trim() !== "") {
                return { type: type, message: res.text.trim() };
            }
            if (typeof res.status === "number" && res.status > 0) {
                return { type: type, message: I18n.T("error.requestFailed", { status: res.status }) };
            }
        }
        if (res instanceof Error && res.message) {
            return { type: "", message: res.message };
        }
        return { type: "", message: I18n.T("error.serverUnreachable") };
    }

    function callRpc(method, input, session) {
        return Server.RpcAsync(RPC_ID, method, input, serverOptions(session)).then(
            (res) => {
                if (res && res.ok) {
                    const body = res.json;
                    const value = body && typeof body === "object" ? body.output : undefined;
                    if (value && typeof value === "object") {
                        return { ok: true, value: value };
                    }
                    return { ok: false, error: I18n.T("error.invalidResponse"), errorType: "" };
                }
                const info = errorInfo(res);
                return { ok: false, error: info.message, errorType: info.type };
            },
            (error) => {
                const info = errorInfo(error);
                return { ok: false, error: info.message, errorType: info.type };
            },
        );
    }

    function currentSession(sessionId) {
        return sessionId === null ? null : Sessions.Get(sessionId);
    }

    function isCurrent(sessionId, op) {
        return !disposed && state.sessionId === sessionId && state.opSeq === op;
    }

    function beginAction(kind, path) {
        state.opSeq += 1;
        state.loadSeq += 1;
        state.loadingList = false;
        state.pending = kind;
        state.pendingPath = path || null;
        state.actionError = null;
        return state.opSeq;
    }

    function loadDirectories(sessionId, session, loadSeq) {
        task.spawn(async () => {
            const result = await callRpc("list", { sessionID: sessionId }, session);
            if (disposed || state.sessionId !== sessionId || loadSeq !== state.loadSeq) {
                return;
            }
            state.loadingList = false;
            if (!result.ok) {
                state.loadError = result.error;
                redraw();
                return;
            }
            state.directories = result.value.directories || [];
            state.loaded = true;
            state.loadError = null;
            redraw();
        });
    }

    function openForSession(sessionId) {
        if (Popover.IsOpen(POPOVER_ID) && state.sessionId === sessionId) {
            Popover.Close();
            return;
        }
        const session = Sessions.Get(sessionId);
        if (session == null) {
            return;
        }

        state.sessionId = sessionId;
        state.directories = [];
        state.loaded = false;
        state.loadingList = true;
        state.loadError = null;
        state.actionError = null;
        state.pending = null;
        state.pendingPath = null;
        state.editingPath = null;
        state.confirmingPath = null;
        state.opSeq += 1;
        state.loadSeq += 1;
        const loadSeq = state.loadSeq;

        Popover.Open({
            id: POPOVER_ID,
            anchorKey: ANCHOR_KEY,
            triggerKey: TRIGGER_KEY,
            side: "bottom",
            align: "end",
            gap: 8,
        });
        redraw();
        loadDirectories(sessionId, session, loadSeq);
    }

    function retryLoad() {
        const sessionId = state.sessionId;
        const session = currentSession(sessionId);
        if (session == null) {
            state.loadError = I18n.T("error.noSession");
            redraw();
            return;
        }
        state.loadSeq += 1;
        state.loadingList = true;
        state.loadError = null;
        redraw();
        loadDirectories(sessionId, session, state.loadSeq);
    }

    function addDirectory() {
        if (state.pending !== null) {
            return;
        }
        const sessionId = state.sessionId;
        const session = currentSession(sessionId);
        if (session == null) {
            state.actionError = I18n.T("error.noSession");
            redraw();
            return;
        }
        const op = beginAction("add", null);
        state.editingPath = null;
        state.confirmingPath = null;
        redraw();

        task.spawn(async () => {
            let picked;
            try {
                picked = await Workspace.PickDirectoryAsync({ title: I18n.T("pick.title") });
            } catch (error) {
                if (!isCurrent(sessionId, op)) {
                    return;
                }
                state.pending = null;
                state.pendingPath = null;
                state.actionError =
                    error instanceof Error && error.message ? error.message : I18n.T("error.pickFailed");
                redraw();
                return;
            }
            if (!isCurrent(sessionId, op)) {
                return;
            }
            if (picked == null || picked === "") {
                state.pending = null;
                state.pendingPath = null;
                redraw();
                return;
            }

            const result = await callRpc("add", { sessionID: sessionId, path: picked }, session);
            if (!isCurrent(sessionId, op)) {
                return;
            }
            state.pending = null;
            state.pendingPath = null;
            if (!result.ok) {
                state.actionError =
                    result.errorType === "primary_directory"
                        ? I18n.T("error.primaryDirectory", { path: picked })
                        : result.error;
                redraw();
                return;
            }
            state.directories = result.value.directories || [];
            state.loaded = true;
            state.loadError = null;
            state.loadingList = false;
            redraw();
        });
    }

    function startEdit(path) {
        if (state.pending !== null) {
            return;
        }
        let entry = null;
        for (const item of state.directories) {
            if (item.path === path) {
                entry = item;
            }
        }
        if (entry == null) {
            return;
        }
        state.actionError = null;
        state.confirmingPath = null;
        state.editingPath = path;
        editor.SetText(entry.description || "");
        redraw();
        task.spawn(async () => {
            await task.wait();
            if (!disposed && state.editingPath === path) {
                editor.Focus();
            }
        });
    }

    function cancelEdit() {
        if (state.pending === "edit") {
            return;
        }
        state.editingPath = null;
        state.actionError = null;
        redraw();
    }

    function saveDescription(path, text) {
        if (state.pending !== null) {
            return;
        }
        const sessionId = state.sessionId;
        const session = currentSession(sessionId);
        if (session == null) {
            state.actionError = I18n.T("error.noSession");
            redraw();
            return;
        }
        const description = typeof text === "string" ? text : editor.Text();
        const op = beginAction("edit", path);
        redraw();

        task.spawn(async () => {
            const result = await callRpc(
                "add",
                { sessionID: sessionId, path: path, description: description },
                session,
            );
            if (!isCurrent(sessionId, op)) {
                return;
            }
            state.pending = null;
            state.pendingPath = null;
            if (!result.ok) {
                state.actionError = result.error;
                redraw();
                return;
            }
            state.directories = result.value.directories || [];
            state.loaded = true;
            state.editingPath = null;
            redraw();
        });
    }

    function askRemove(path) {
        if (state.pending !== null) {
            return;
        }
        state.actionError = null;
        state.editingPath = null;
        state.confirmingPath = path;
        redraw();
    }

    function cancelRemove() {
        if (state.pending === "remove") {
            return;
        }
        state.confirmingPath = null;
        redraw();
    }

    function removeDirectory(path) {
        if (state.pending !== null) {
            return;
        }
        const sessionId = state.sessionId;
        const session = currentSession(sessionId);
        if (session == null) {
            state.actionError = I18n.T("error.noSession");
            redraw();
            return;
        }
        const op = beginAction("remove", path);
        state.editingPath = null;
        state.confirmingPath = null;
        redraw();

        task.spawn(async () => {
            const result = await callRpc("remove", { sessionID: sessionId, path: path }, session);
            if (!isCurrent(sessionId, op)) {
                return;
            }
            state.pending = null;
            state.pendingPath = null;
            if (!result.ok) {
                state.actionError = result.error;
                redraw();
                return;
            }
            state.directories = result.value.directories || [];
            state.loaded = true;
            redraw();
        });
    }

    function errorBanner(key, message) {
        return ui.row(
            {
                key: key,
                role: "alert",
                w: "full",
                gap: 6,
                px: 8,
                py: 6,
                radius: 4,
                fill: "status-danger-bg",
                align: "start",
            },
            [
                ui.icon("circle-exclamation", {
                    key: "icon",
                    size: 14,
                    color: "status-danger-strong",
                    mt: 1,
                }),
                ui.text(message, {
                    key: "text",
                    size: 12,
                    lineHeight: 16,
                    color: "status-danger-strong",
                    wrap: true,
                    grow: 1,
                    shrink: true,
                    minW: 0,
                }),
            ],
        );
    }

    function editRow(view, entry, rowKey) {
        const saving = state.pending === "edit";
        return ui.col({ key: rowKey, w: "full", gap: 6, px: 8, py: 6, radius: 4 }, [
            ui.text(entry.path, {
                key: "path",
                help: entry.path,
                size: 12,
                lineHeight: 16,
                color: "text-chrome",
                mono: true,
                truncate: true,
                dir: "ltr",
                selectable: true,
            }),
            ui.field({
                key: "edit-field",
                editor: editor,
                label: I18n.T("descriptionLabel"),
                placeholder: I18n.T("descriptionPlaceholder"),
                size: "small",
                w: "full",
                disabled: saving,
                onSubmit: view.Handler((event) => {
                    const text = event && typeof event.text === "string" ? event.text : editor.Text();
                    saveDescription(entry.path, text);
                }),
            }),
            ui.row({ key: "edit-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                ui.button({
                    key: "edit-cancel",
                    text: I18n.T("cancel"),
                    size: "small",
                    variant: "ghost",
                    disabled: saving,
                    onPress: view.Handler(() => cancelEdit()),
                }),
                ui.button({
                    key: "edit-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    loading: saving,
                    onPress: view.Handler(() => saveDescription(entry.path, editor.Text())),
                }),
            ]),
        ]);
    }

    function confirmRow(view, entry, rowKey) {
        const removing = state.pending === "remove" && state.pendingPath === entry.path;
        return ui.col({ key: rowKey, w: "full", gap: 6, px: 8, py: 6, radius: 4 }, [
            ui.text(entry.path, {
                key: "path",
                help: entry.path,
                size: 12,
                lineHeight: 16,
                color: "text-chrome",
                mono: true,
                truncate: true,
                dir: "ltr",
                selectable: true,
            }),
            ui.text(I18n.T("confirm.body"), {
                key: "confirm-body",
                size: 12,
                lineHeight: 16,
                color: "text-weak",
                wrap: true,
            }),
            ui.row({ key: "confirm-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                ui.button({
                    key: "confirm-cancel",
                    text: I18n.T("cancel"),
                    size: "small",
                    variant: "ghost",
                    disabled: removing,
                    onPress: view.Handler(() => cancelRemove()),
                }),
                ui.button({
                    key: "confirm-remove",
                    text: I18n.T("confirm.remove"),
                    size: "small",
                    variant: "danger",
                    loading: removing,
                    onPress: view.Handler(() => removeDirectory(entry.path)),
                }),
            ]),
        ]);
    }

    function directoryRow(view, entry, index) {
        const rowKey = `dir:${index}`;
        if (state.editingPath === entry.path) {
            return editRow(view, entry, rowKey);
        }
        if (state.confirmingPath === entry.path) {
            return confirmRow(view, entry, rowKey);
        }
        const busy = state.pending !== null;
        return ui.row({ key: rowKey, w: "full", gap: 4, align: "center", px: 8, py: 6, radius: 4 }, [
            ui.col({ key: "text", grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.text(entry.path, {
                    key: "path",
                    help: entry.path,
                    size: 12,
                    lineHeight: 16,
                    color: "text-chrome",
                    mono: true,
                    truncate: true,
                    dir: "ltr",
                    selectable: true,
                }),
                ui.text(entry.description ? entry.description : I18n.T("noDescription"), {
                    key: "description",
                    ...(entry.description ? { help: entry.description } : {}),
                    size: 12,
                    lineHeight: 16,
                    color: entry.description ? "text-weak" : "text-faint",
                    truncate: true,
                    dir: "auto",
                    selectable: !!entry.description,
                }),
            ]),
            ui.iconButton({
                key: "edit",
                icon: "pencil-line",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("editDescription"),
                help: I18n.T("editDescription"),
                disabled: busy,
                onPress: view.Handler(() => startEdit(entry.path)),
            }),
            ui.iconButton({
                key: "remove",
                icon: "outline-trash",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("remove"),
                help: I18n.T("remove"),
                disabled: busy,
                onPress: view.Handler(() => askRemove(entry.path)),
            }),
        ]);
    }

    function addRow(view, disabled) {
        const adding = state.pending === "add";
        return ui.row(
            {
                key: "add",
                role: "button",
                label: I18n.T("add"),
                w: "full",
                minH: 32,
                pl: 10,
                pr: 8,
                py: 4,
                gap: 8,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                hoverTransition: "instant",
                disabled: adding || disabled,
                opacity: adding || disabled ? 0.6 : 1,
                onPress: view.Handler(() => addDirectory()),
            },
            [
                adding
                    ? ui.loader({ key: "add-loader", size: 14 })
                    : ui.icon("folder-add-left", { key: "add-icon", size: 16, color: "icon-weak" }),
                ui.text(I18n.T("add"), {
                    key: "add-text",
                    size: 13,
                    weight: "regular",
                    lineHeight: 16,
                    color: "text-chrome",
                    truncate: true,
                    grow: 1,
                    shrink: true,
                    minW: 0,
                }),
            ],
        );
    }

    function card(view, sessionMissing) {
        const children = [
            ui.row(
                {
                    key: "heading",
                    w: "full",
                    minH: 28,
                    pl: 12,
                    pr: 10,
                    py: 4,
                    gap: 6,
                    align: "center",
                },
                [
                    ui.text(I18n.T("title"), {
                        key: "title",
                        size: 13,
                        weight: "regular",
                        lineHeight: 16,
                        color: "text-faint",
                        truncate: true,
                        grow: 1,
                        shrink: true,
                        minW: 0,
                        dir: "auto",
                    }),
                    state.loadingList && state.loaded
                        ? ui.loader({ key: "refreshing", size: 12 })
                        : ui.spacer({ key: "heading-spacer" }),
                ],
            ),
        ];

        if (sessionMissing) {
            children.push(errorBanner("session-error", I18n.T("error.noSession")));
            return ui.col({ key: "multi-root-popover" }, [
                ui.col(
                    {
                        key: "multi-root-card",
                        role: "group",
                        label: I18n.T("title"),
                        w: 280,
                        pad: 2,
                        gap: 2,
                        radius: 6,
                        fill: "surface-1",
                        shadow: "floating",
                    },
                    children,
                ),
            ]);
        }

        if (state.loadError) {
            children.push(errorBanner("load-error", state.loadError));
        }
        if (state.actionError) {
            children.push(errorBanner("action-error", state.actionError));
        }

        if (!state.loaded) {
            if (state.loadingList) {
                children.push(
                    ui.row(
                        {
                            key: "loading",
                            w: "full",
                            gap: 8,
                            px: 10,
                            py: 8,
                            align: "center",
                        },
                        [
                            ui.loader({ key: "loader", size: 14 }),
                            ui.text(I18n.T("loading"), {
                                key: "loading-text",
                                size: 12,
                                lineHeight: 16,
                                color: "text-weak",
                                grow: 1,
                                shrink: true,
                                minW: 0,
                            }),
                        ],
                    ),
                );
            } else if (state.loadError) {
                children.push(
                    ui.row({ key: "retry-row", w: "full", px: 8, py: 4, justify: "end" }, [
                        ui.button({
                            key: "retry",
                            text: I18n.T("retry"),
                            icon: "refresh",
                            size: "small",
                            variant: "ghost",
                            onPress: view.Handler(() => retryLoad()),
                        }),
                    ]),
                );
            }
        } else if (state.directories.length === 0) {
            children.push(
                ui.col({ key: "empty", w: "full", gap: 4, px: 10, py: 10 }, [
                    ui.text(I18n.T("empty.title"), {
                        key: "empty-title",
                        size: 13,
                        weight: "medium",
                        lineHeight: 18,
                        color: "text-base",
                    }),
                    ui.text(I18n.T("empty.hint"), {
                        key: "empty-hint",
                        size: 12,
                        lineHeight: 16,
                        color: "text-weak",
                        wrap: true,
                    }),
                ]),
            );
        } else {
            const rows = [];
            for (let index = 0; index < state.directories.length; index += 1) {
                rows.push(directoryRow(view, state.directories[index], index));
            }
            children.push(
                ui.col(
                    {
                        key: "multi-root-rows",
                        w: "full",
                        gap: 2,
                        scrollY: true,
                        maxH: 360,
                    },
                    rows,
                ),
            );
        }

        children.push(ui.divider({ key: "divider" }));
        children.push(addRow(view, state.pending !== null || (state.loadingList && !state.loaded)));

        return ui.col({ key: "multi-root-popover" }, [
            ui.col(
                {
                    key: "multi-root-card",
                    role: "group",
                    label: I18n.T("title"),
                    w: 280,
                    pad: 2,
                    gap: 2,
                    radius: 6,
                    fill: "surface-1",
                    shadow: "floating",
                },
                children,
            ),
        ]);
    }

    ctx.AddSlot({
        id: "header",
        at: "session.header",
        order: 30,
        render: (view, props) => {
            const sessionId = props.sessionId;
            if (!sessionId) {
                return null;
            }
            const session = Sessions.Get(sessionId);
            if (session == null) {
                return null;
            }
            const open = Popover.IsOpen(POPOVER_ID);
            const locale = I18n.Locale().id;
            return view.Memo("multi-root-header", `${sessionId}:${open ? 1 : 0}:${locale}`, () =>
                ui.iconButton({
                    key: TRIGGER_KEY,
                    icon: "folder",
                    size: "normal",
                    variant: "ghost-muted",
                    label: I18n.T("tooltip"),
                    help: I18n.T("tooltip"),
                    expanded: open,
                    onPress: view.Handler(() => openForSession(sessionId)),
                }),
            );
        },
    });

    ctx.AddPopover({
        id: POPOVER_ID,
        title: I18n.T("title"),
        render: (view) => {
            const sessionId = state.sessionId;
            const session = sessionId === null ? null : Sessions.Get(sessionId);
            const sessionOk = session != null ? 1 : 0;
            const locale = I18n.Locale().id;
            const version = [
                sessionOk,
                state.loaded ? 1 : 0,
                state.loadingList ? 1 : 0,
                state.loadError || "",
                state.actionError || "",
                state.pending || "",
                state.pendingPath || "",
                state.editingPath || "",
                state.confirmingPath || "",
                state.directories.length,
                editor.Version(),
                changed.Version(),
                locale,
            ].join(":");
            return view.Memo("multi-root-popover", version, () => card(view, session == null));
        },
    });
});
