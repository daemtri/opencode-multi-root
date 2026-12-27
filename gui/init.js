// Side panel for opencode.multi-root: manages projects and their noted directories through the
// server plugin RPC, and shows which project the current session belongs to.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "opencode.multi-root";
const PANEL_ID = "projects";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Workspace = ctx.GetService("Workspace");
    const Layout = ctx.GetService("Layout");

    const changed = ctx.CreateSignal();
    const editor = ctx.CreateEditor();

    let disposed = false;
    const state = {
        sessionId: null,
        sessionDirectory: "",
        projects: [],
        currentProjectID: null,
        loaded: false,
        loading: false,
        loadError: null,
        actionError: null,
        pending: null,
        pendingKey: null,
        editing: null,
        confirming: null,
        loadSeq: 0,
        opSeq: 0,
        initialLoadSessionId: null,
    };

    function redraw() {
        if (!disposed) changed.Fire();
    }

    ctx.Disposing.Connect(() => {
        disposed = true;
        state.loadSeq += 1;
        state.opSeq += 1;
    });

    function serverOptions(session) {
        const options = {};
        if (session && session.serverId) options.server = session.serverId;
        if (session && session.directory) options.directory = session.directory;
        return Object.keys(options).length > 0 ? options : undefined;
    }

    function errorInfo(res) {
        if (res && typeof res === "object") {
            const body = res.json;
            let type = "";
            if (body && typeof body === "object") {
                if (typeof body.type === "string") type = body.type;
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

    function actionErrorMessage(result) {
        switch (result.errorType) {
            case "duplicate_name":
                return I18n.T("error.duplicateName");
            case "invalid_name":
                return I18n.T("error.invalidName");
            case "directory_in_use":
                return I18n.T("error.directoryInUse");
            case "project_not_found":
                return I18n.T("error.projectNotFound");
            case "not_found":
                return I18n.T("error.notFound");
            default:
                return result.error;
        }
    }

    function findProject(projectID) {
        for (const project of state.projects) {
            if (project.id === projectID) return project;
        }
        return null;
    }

    function findDirectory(projectID, path) {
        const project = findProject(projectID);
        if (project == null) return null;
        for (const entry of project.directories || []) {
            if (entry.path === path) return entry;
        }
        return null;
    }

    function actionSession() {
        const sessionId = state.sessionId;
        const session = sessionId === null ? null : Sessions.Get(sessionId);
        if (sessionId === null || session == null) {
            state.actionError = I18n.T("error.noSession");
            redraw();
            return null;
        }
        return { sessionId: sessionId, session: session };
    }

    function isCurrent(op) {
        return !disposed && state.opSeq === op;
    }

    function applyState(value) {
        state.projects = value && Array.isArray(value.projects) ? value.projects : [];
        state.currentProjectID =
            value && typeof value.currentProjectID === "string" ? value.currentProjectID : null;
        state.loaded = true;
        state.loading = false;
        state.loadError = null;
    }

    async function loadState(sessionId, loadSeq) {
        const session = sessionId === null ? null : Sessions.Get(sessionId);
        if (session == null) {
            if (disposed || state.sessionId !== sessionId || loadSeq !== state.loadSeq) return;
            state.loading = false;
            state.loadError = I18n.T("error.noSession");
            redraw();
            return;
        }
        const result = await callRpc("state", { sessionID: sessionId }, session);
        if (disposed || state.sessionId !== sessionId || loadSeq !== state.loadSeq) return;
        state.loading = false;
        if (!result.ok) {
            state.loadError = result.error;
            redraw();
            return;
        }
        applyState(result.value);
        redraw();
    }

    function refreshFromUI() {
        if (disposed || state.sessionId === null) return;
        state.loadSeq += 1;
        const loadSeq = state.loadSeq;
        const sessionId = state.sessionId;
        state.loading = true;
        state.loadError = null;
        redraw();
        task.spawn(() => loadState(sessionId, loadSeq));
    }

    function retryLoad() {
        refreshFromUI();
    }

    function scheduleInitialLoad(sessionId) {
        state.loadSeq += 1;
        const loadSeq = state.loadSeq;
        state.loading = true;
        task.defer(() => {
            if (disposed || state.sessionId !== sessionId || state.loadSeq !== loadSeq) return;
            task.spawn(() => loadState(sessionId, loadSeq));
        });
    }

    function syncSession(props) {
        const sessionId = typeof props.sessionId === "string" ? props.sessionId : null;
        const directory = typeof props.directory === "string" ? props.directory : "";
        if (sessionId !== state.sessionId) {
            state.sessionId = sessionId;
            state.sessionDirectory = directory;
            state.projects = [];
            state.currentProjectID = null;
            state.loaded = false;
            state.loading = false;
            state.loadError = null;
            state.actionError = null;
            state.pending = null;
            state.pendingKey = null;
            state.editing = null;
            state.confirming = null;
            state.loadSeq += 1;
            state.opSeq += 1;
            state.initialLoadSessionId = null;
        } else if (directory) {
            state.sessionDirectory = directory;
        }
        if (sessionId !== null && !state.loaded && !state.loading && state.initialLoadSessionId !== sessionId) {
            state.initialLoadSessionId = sessionId;
            scheduleInitialLoad(sessionId);
        }
    }

    function beginAction(kind, key) {
        state.opSeq += 1;
        state.loadSeq += 1;
        state.loading = false;
        state.pending = kind;
        state.pendingKey = key || null;
        state.actionError = null;
        return state.opSeq;
    }

    function fieldText(event) {
        return event && typeof event.text === "string" ? event.text : editor.Text();
    }

    function focusEditorSoon() {
        task.spawn(async () => {
            await task.wait();
            if (!disposed && state.editing !== null) editor.Focus();
        });
    }

    function startCreate() {
        if (state.pending !== null) return;
        state.actionError = null;
        state.confirming = null;
        state.editing = { kind: "create" };
        editor.SetText("");
        redraw();
        focusEditorSoon();
    }

    function startRename(projectID) {
        if (state.pending !== null) return;
        const project = findProject(projectID);
        if (project == null) return;
        state.actionError = null;
        state.confirming = null;
        state.editing = { kind: "rename", projectID: projectID };
        editor.SetText(project.name || "");
        redraw();
        focusEditorSoon();
    }

    function startEditNote(projectID, path) {
        if (state.pending !== null) return;
        const entry = findDirectory(projectID, path);
        if (entry == null) return;
        state.actionError = null;
        state.confirming = null;
        state.editing = { kind: "note", projectID: projectID, path: path };
        editor.SetText(entry.description || "");
        redraw();
        focusEditorSoon();
    }

    function cancelEdit() {
        if (state.pending === "create" || state.pending === "rename" || state.pending === "note") return;
        state.editing = null;
        state.actionError = null;
        redraw();
    }

    function askDelete(projectID) {
        if (state.pending !== null) return;
        state.actionError = null;
        state.editing = null;
        state.confirming = { kind: "delete", projectID: projectID };
        redraw();
    }

    function askRemoveDirectory(projectID, path) {
        if (state.pending !== null) return;
        state.actionError = null;
        state.editing = null;
        state.confirming = { kind: "remove", projectID: projectID, path: path };
        redraw();
    }

    function cancelConfirm() {
        if (state.pending === "delete" || state.pending === "remove") return;
        state.confirming = null;
        redraw();
    }

    function createProject(text) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const name = typeof text === "string" ? text : editor.Text();
        const op = beginAction("create", null);
        redraw();
        task.spawn(async () => {
            const result = await callRpc("createProject", { sessionID: info.sessionId, name: name }, info.session);
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            state.editing = null;
            redraw();
        });
    }

    function renameProject(projectID, text) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const name = typeof text === "string" ? text : editor.Text();
        const op = beginAction("rename", projectID);
        redraw();
        task.spawn(async () => {
            const result = await callRpc(
                "renameProject",
                { sessionID: info.sessionId, projectID: projectID, name: name },
                info.session,
            );
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            state.editing = null;
            redraw();
        });
    }

    function deleteProject(projectID) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const op = beginAction("delete", projectID);
        redraw();
        task.spawn(async () => {
            const result = await callRpc(
                "deleteProject",
                { sessionID: info.sessionId, projectID: projectID },
                info.session,
            );
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            state.confirming = null;
            redraw();
        });
    }

    function addDirectory(projectID) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const op = beginAction("add", projectID);
        state.editing = null;
        state.confirming = null;
        redraw();
        task.spawn(async () => {
            let picked;
            try {
                picked = await Workspace.PickDirectoryAsync({ title: I18n.T("pick.title") });
            } catch (error) {
                if (!isCurrent(op)) return;
                state.pending = null;
                state.pendingKey = null;
                state.actionError =
                    error instanceof Error && error.message ? error.message : I18n.T("error.pickFailed");
                redraw();
                return;
            }
            if (!isCurrent(op)) return;
            if (picked == null || picked === "") {
                state.pending = null;
                state.pendingKey = null;
                redraw();
                return;
            }
            const result = await callRpc(
                "addDirectory",
                { sessionID: info.sessionId, projectID: projectID, path: picked },
                info.session,
            );
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            redraw();
        });
    }

    function saveNote(projectID, path, text) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const description = typeof text === "string" ? text : editor.Text();
        const key = projectID + "\0" + path;
        const op = beginAction("note", key);
        redraw();
        task.spawn(async () => {
            const result = await callRpc(
                "addDirectory",
                { sessionID: info.sessionId, projectID: projectID, path: path, description: description },
                info.session,
            );
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            state.editing = null;
            redraw();
        });
    }

    function removeDirectory(projectID, path) {
        if (state.pending !== null) return;
        const info = actionSession();
        if (info == null) return;
        const key = projectID + "\0" + path;
        const op = beginAction("remove", key);
        redraw();
        task.spawn(async () => {
            const result = await callRpc(
                "removeDirectory",
                { sessionID: info.sessionId, projectID: projectID, path: path },
                info.session,
            );
            if (!isCurrent(op)) return;
            state.pending = null;
            state.pendingKey = null;
            if (!result.ok) {
                state.actionError = actionErrorMessage(result);
                redraw();
                return;
            }
            applyState(result.value);
            state.confirming = null;
            redraw();
        });
    }

    const AVATAR_COLORS = [
        "avatar-orange",
        "avatar-yellow",
        "avatar-cyan",
        "avatar-green",
        "avatar-red",
        "avatar-pink",
        "avatar-blue",
        "avatar-purple",
    ];

    function hashString(value) {
        let hash = 0;
        for (let index = 0; index < value.length; index += 1) {
            hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
        }
        return hash;
    }

    function avatarColor(project) {
        const seed = String((project && (project.id || project.name)) || "project");
        return AVATAR_COLORS[hashString(seed) % AVATAR_COLORS.length];
    }

    function avatarInitial(project) {
        const name = String((project && project.name) || "?").trim();
        const first = Array.from(name)[0] || "?";
        return first.toUpperCase();
    }

    function avatarTile(project, key) {
        return ui.box(
            {
                key: key,
                w: 26,
                h: 26,
                center: true,
                radius: 8,
                fill: avatarColor(project),
                border: "avatar-ring",
                borderWidth: 1,
                shrink: false,
            },
            [
                ui.text(avatarInitial(project), {
                    key: "avatar-text",
                    size: 12,
                    weight: "semibold",
                    lineHeight: 14,
                    color: "avatar-text",
                    noWrap: true,
                }),
            ],
        );
    }

    function iconTile(icon, options) {
        const opts = options || {};
        const size = typeof opts.size === "number" ? opts.size : 20;
        const tileProps = {
            key: opts.key || "icon-tile",
            w: size,
            h: size,
            center: true,
            radius: opts.radius === undefined ? 6 : opts.radius,
            fill: opts.fill || "surface-2",
            border: opts.border,
            borderWidth: opts.border ? 1 : undefined,
            shrink: false,
        };
        if (opts.gradient) {
            tileProps.gradient = opts.gradient;
            tileProps.angle = opts.angle === undefined ? 135 : opts.angle;
        }
        return ui.box(tileProps, [
            ui.icon(icon, {
                key: "icon",
                size: opts.iconSize || 12,
                color: opts.color || "icon-weak",
            }),
        ]);
    }

    function statusDot(color) {
        return ui.box({ key: "status-dot", w: 6, h: 6, radius: 999, fill: color, shrink: false });
    }

    function errorBanner(key, message) {
        return ui.row(
            {
                key: key,
                role: "alert",
                w: "full",
                gap: 6,
                px: 9,
                py: 7,
                radius: 8,
                fill: "status-danger-bg",
                border: "border-weak",
                borderWidth: 1,
                align: "start",
            },
            [
                ui.icon("circle-exclamation", {
                    key: "icon",
                    size: 13,
                    color: "status-danger-strong",
                    mt: 1,
                    shrink: false,
                }),
                ui.text(message, {
                    key: "text",
                    size: 11,
                    lineHeight: 15,
                    color: "status-danger-strong",
                    wrap: true,
                    grow: 1,
                    shrink: true,
                    minW: 0,
                }),
            ],
        );
    }

    function loadErrorCard(view, message) {
        return ui.col(
            {
                key: "load-error",
                role: "alert",
                w: "full",
                gap: 7,
                pad: 10,
                radius: 10,
                fill: "status-danger-bg",
                border: "border-weak",
                borderWidth: 1,
            },
            [
                ui.row({ key: "load-error-head", w: "full", gap: 6, align: "center" }, [
                    ui.icon("circle-exclamation", {
                        key: "load-error-icon",
                        size: 14,
                        color: "status-danger-strong",
                        shrink: false,
                    }),
                    ui.text(I18n.T("error.loadTitle"), {
                        key: "load-error-title",
                        size: 12,
                        weight: "semibold",
                        lineHeight: 16,
                        color: "status-danger-strong",
                        grow: 1,
                        truncate: true,
                    }),
                ]),
                ui.text(message, {
                    key: "text",
                    size: 11,
                    lineHeight: 15,
                    color: "status-danger-strong",
                    wrap: true,
                    selectable: true,
                }),
                ui.row({ key: "load-error-actions", w: "full", justify: "end" }, [
                    ui.button({
                        key: "retry",
                        text: I18n.T("retry"),
                        icon: "refresh",
                        size: "small",
                        variant: "outline",
                        onPress: view.Handler(() => retryLoad()),
                    }),
                ]),
            ],
        );
    }

    function pathText(value, key) {
        return ui.text(value, {
            key: key,
            help: value,
            size: 11,
            lineHeight: 15,
            color: "text-chrome",
            mono: true,
            truncate: true,
            dir: "ltr",
            selectable: true,
        });
    }

    function header(view) {
        return ui.frame(
            {
                key: "panel-header-band",
                direction: "row",
                w: "full",
                px: 12,
                pt: 10,
                pb: 10,
                gap: 8,
                align: "center",
                gradient: ["surface-1", "bg-base"],
                angle: 180,
                borderSides: [0, 0, 1, 0],
                border: "border-weak",
            },
            [
                ui.box(
                    {
                        key: "panel-icon-tile",
                        w: 30,
                        h: 30,
                        center: true,
                        radius: 9,
                        gradient: ["accent", "accent-hover"],
                        angle: 135,
                        shrink: false,
                    },
                    [ui.icon("folder", { key: "panel-icon", size: 16, color: "icon-on-accent" })],
                ),
                ui.col({ key: "panel-heading", gap: 1, grow: 1, shrink: true, minW: 0 }, [
                    ui.text(I18n.T("panel.title"), {
                        key: "panel-title",
                        size: 14,
                        weight: "semibold",
                        lineHeight: 18,
                        color: "text-strong",
                        truncate: true,
                    }),
                    ui.text(I18n.T("panel.description"), {
                        key: "panel-subtitle",
                        size: 11,
                        lineHeight: 14,
                        color: "text-weak",
                        truncate: true,
                    }),
                ]),
                state.loading && state.loaded ? ui.loader({ key: "refreshing", size: 11 }) : null,
                ui.iconButton({
                    key: "refresh",
                    icon: "refresh",
                    size: "small",
                    variant: "ghost-muted",
                    label: I18n.T("refresh"),
                    help: I18n.T("refresh"),
                    disabled: state.loading || state.pending !== null,
                    onPress: view.Handler(() => refreshFromUI()),
                }),
                ui.button({
                    key: "new-project",
                    text: I18n.T("newProject"),
                    icon: "plus",
                    size: "small",
                    variant: "primary",
                    disabled: state.pending !== null,
                    onPress: view.Handler(() => startCreate()),
                }),
            ],
        );
    }

    function statusBlock() {
        const current = state.currentProjectID === null ? null : findProject(state.currentProjectID);
        if (current != null) {
            return ui.col(
                {
                    key: "session-status",
                    role: "group",
                    label: I18n.T("session.using", { name: current.name }),
                    w: "full",
                    gap: 7,
                    pad: 10,
                    radius: 10,
                    gradient: ["accent-subtle", "surface-1"],
                    angle: 135,
                    border: "border-weak",
                    borderWidth: 1,
                },
                [
                    ui.row({ key: "session-status-head", w: "full", gap: 6, align: "center" }, [
                        statusDot("status-success"),
                        ui.text(I18n.T("session.current"), {
                            key: "session-current-label",
                            size: 11,
                            weight: "semibold",
                            lineHeight: 14,
                            color: "text-weak",
                            grow: 1,
                            truncate: true,
                        }),
                        ui.badge({
                            key: "session-injected-badge",
                            text: I18n.T("session.injectedBadge"),
                            variant: "accent",
                        }),
                    ]),
                    ui.row({ key: "session-status-main", w: "full", gap: 8, align: "center", minW: 0 }, [
                        avatarTile(current, "session-avatar"),
                        ui.text(I18n.T("session.using", { name: current.name }), {
                            key: "session-status-text",
                            size: 13,
                            weight: "semibold",
                            lineHeight: 17,
                            color: "text-strong",
                            wrap: true,
                            grow: 1,
                            shrink: true,
                            minW: 0,
                        }),
                    ]),
                ],
            );
        }
        return ui.col(
            {
                key: "session-status",
                w: "full",
                gap: 6,
                pad: 10,
                radius: 10,
                gradient: ["surface-1", "surface-2"],
                angle: 135,
                border: "border-weak",
                borderWidth: 1,
            },
            [
                ui.row({ key: "session-status-head", w: "full", gap: 6, align: "center" }, [
                    ui.icon("info", {
                        key: "session-unmatched-icon",
                        size: 13,
                        color: "icon-weaker",
                        shrink: false,
                    }),
                    ui.text(I18n.T("session.current"), {
                        key: "session-current-label",
                        size: 11,
                        weight: "semibold",
                        lineHeight: 14,
                        color: "text-weaker",
                        grow: 1,
                        truncate: true,
                    }),
                    ui.badge({
                        key: "session-no-match-badge",
                        text: I18n.T("session.noMatchBadge"),
                        variant: "neutral",
                    }),
                ]),
                ui.text(I18n.T("session.unmatched.title"), {
                    key: "session-unmatched-title",
                    size: 12,
                    weight: "semibold",
                    lineHeight: 16,
                    color: "text-strong",
                    wrap: true,
                }),
                ui.text(I18n.T("session.unmatched.hint"), {
                    key: "session-unmatched-hint",
                    size: 11,
                    lineHeight: 15,
                    color: "text-weak",
                    wrap: true,
                }),
                ui.row(
                    {
                        key: "session-directory",
                        w: "full",
                        gap: 5,
                        px: 7,
                        py: 4,
                        radius: 6,
                        fill: "surface-2",
                        border: "border-weak",
                        borderWidth: 1,
                        align: "center",
                        minW: 0,
                    },
                    [
                        ui.icon("folder", {
                            key: "session-directory-icon",
                            size: 11,
                            color: "icon-weaker",
                            shrink: false,
                        }),
                        ui.text(state.sessionDirectory || "", {
                            key: "session-directory-path",
                            help: state.sessionDirectory || "",
                            size: 11,
                            lineHeight: 14,
                            color: "text-weak",
                            mono: true,
                            truncate: true,
                            dir: "ltr",
                            grow: 1,
                            shrink: true,
                            minW: 0,
                        }),
                    ],
                ),
            ],
        );
    }

    function loadingCard() {
        return ui.col(
            {
                key: "panel-loading",
                w: "full",
                gap: 8,
                pad: 16,
                radius: 10,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                align: "center",
                justify: "center",
            },
            [
                ui.loader({ key: "loader", size: 16 }),
                ui.text(I18n.T("loading"), {
                    key: "loading-text",
                    size: 11,
                    lineHeight: 15,
                    color: "text-weak",
                    textAlign: "center",
                }),
            ],
        );
    }

    function emptyCard(view) {
        return ui.col(
            {
                key: "empty",
                w: "full",
                gap: 8,
                pad: 16,
                radius: 10,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                align: "center",
            },
            [
                iconTile("folder-add-left", {
                    key: "empty-icon",
                    size: 38,
                    radius: 11,
                    iconSize: 19,
                    gradient: ["accent-subtle", "surface-2"],
                    color: "text-interactive",
                    border: "border-weak",
                }),
                ui.text(I18n.T("empty.title"), {
                    key: "empty-title",
                    size: 13,
                    weight: "semibold",
                    lineHeight: 17,
                    color: "text-strong",
                    textAlign: "center",
                }),
                ui.text(I18n.T("empty.hint"), {
                    key: "empty-hint",
                    size: 11,
                    lineHeight: 15,
                    color: "text-weak",
                    wrap: true,
                    textAlign: "center",
                    maxW: 240,
                }),
                ui.button({
                    key: "empty-new-project",
                    text: I18n.T("newProject"),
                    icon: "plus",
                    size: "small",
                    variant: "primary",
                    disabled: state.pending !== null,
                    onPress: view.Handler(() => startCreate()),
                }),
            ],
        );
    }

    function newProjectForm(view) {
        const saving = state.pending === "create";
        return ui.col(
            {
                key: "new-project-form",
                w: "full",
                gap: 7,
                pad: 10,
                radius: 10,
                fill: "surface-1",
                gradient: ["accent-subtle", "surface-1"],
                angle: 135,
                border: "border-weak",
                borderWidth: 1,
            },
            [
                ui.row({ key: "new-project-head", w: "full", gap: 6, align: "center" }, [
                    ui.icon("plus", {
                        key: "new-project-icon",
                        size: 13,
                        color: "text-interactive",
                        shrink: false,
                    }),
                    ui.text(I18n.T("newProject"), {
                        key: "new-project-title",
                        size: 12,
                        weight: "semibold",
                        lineHeight: 16,
                        color: "text-strong",
                        grow: 1,
                        truncate: true,
                    }),
                ]),
                ui.field({
                    key: "new-project-field",
                    editor: editor,
                    placeholder: I18n.T("projectNamePlaceholder"),
                    size: "small",
                    w: "full",
                    disabled: saving,
                    onSubmit: view.Handler((event) => createProject(fieldText(event))),
                }),
                ui.row({ key: "new-project-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                    ui.button({
                        key: "new-project-cancel",
                        text: I18n.T("cancel"),
                        size: "small",
                        variant: "ghost",
                        disabled: saving,
                        onPress: view.Handler(() => cancelEdit()),
                    }),
                    ui.button({
                        key: "new-project-create",
                        text: I18n.T("create"),
                        size: "small",
                        variant: "primary",
                        loading: saving,
                        onPress: view.Handler(() => createProject(editor.Text())),
                    }),
                ]),
            ],
        );
    }

    function projectHeaderRow(view, project) {
        const busy = state.pending !== null;
        const isCurrent = project.id === state.currentProjectID;
        const directories = Array.isArray(project.directories) ? project.directories : [];
        return ui.row({ key: "project-header", w: "full", gap: 6, align: "center", minW: 0 }, [
            avatarTile(project, "project-avatar"),
            ui.col({ key: "project-heading", gap: 1, grow: 1, shrink: true, minW: 0 }, [
                ui.row({ key: "project-title-row", w: "full", gap: 6, align: "center", minW: 0 }, [
                    ui.text(project.name, {
                        key: "project-name",
                        help: project.name,
                        size: 13,
                        weight: "semibold",
                        lineHeight: 17,
                        color: "text-strong",
                        truncate: true,
                        grow: 1,
                        shrink: true,
                        minW: 0,
                        dir: "auto",
                    }),
                    isCurrent
                        ? ui.badge({
                              key: "current-badge",
                              text: I18n.T("currentBadge"),
                              variant: "accent",
                          })
                        : null,
                ]),
                ui.text(I18n.T("directoryCount", { count: directories.length }), {
                    key: "project-count",
                    size: 11,
                    lineHeight: 14,
                    color: "text-weaker",
                    truncate: true,
                }),
            ]),
            ui.iconButton({
                key: "rename-project",
                icon: "pencil-line",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("rename"),
                help: I18n.T("rename"),
                disabled: busy,
                onPress: view.Handler(() => startRename(project.id)),
            }),
            ui.iconButton({
                key: "delete-project",
                icon: "outline-trash",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("deleteProject"),
                help: I18n.T("deleteProject"),
                disabled: busy,
                onPress: view.Handler(() => askDelete(project.id)),
            }),
        ]);
    }

    function renameForm(view, project) {
        const saving = state.pending === "rename" && state.pendingKey === project.id;
        return ui.col({ key: "rename-form:" + project.id, w: "full", gap: 6 }, [
            ui.field({
                key: "rename-field",
                editor: editor,
                placeholder: I18n.T("projectNamePlaceholder"),
                size: "small",
                w: "full",
                disabled: saving,
                onSubmit: view.Handler((event) => renameProject(project.id, fieldText(event))),
            }),
            ui.row({ key: "rename-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                ui.button({
                    key: "rename-cancel",
                    text: I18n.T("cancel"),
                    size: "small",
                    variant: "ghost",
                    disabled: saving,
                    onPress: view.Handler(() => cancelEdit()),
                }),
                ui.button({
                    key: "rename-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    loading: saving,
                    onPress: view.Handler(() => renameProject(project.id, editor.Text())),
                }),
            ]),
        ]);
    }

    function deleteConfirmRow(view, project) {
        const removing = state.pending === "delete" && state.pendingKey === project.id;
        return ui.col(
            { key: "delete-confirm:" + project.id, w: "full", gap: 7, pad: 9, radius: 8, fill: "status-danger-bg" },
            [
                ui.row({ key: "delete-confirm-row", w: "full", gap: 6, align: "start" }, [
                    ui.icon("circle-exclamation", {
                        key: "delete-confirm-icon",
                        size: 13,
                        color: "status-danger-strong",
                        mt: 1,
                        shrink: false,
                    }),
                    ui.text(I18n.T("confirmDelete.body", { name: project.name }), {
                        key: "delete-confirm-body",
                        size: 11,
                        lineHeight: 15,
                        color: "status-danger-strong",
                        wrap: true,
                        grow: 1,
                        shrink: true,
                        minW: 0,
                    }),
                ]),
                ui.row({ key: "delete-confirm-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                    ui.button({
                        key: "delete-cancel",
                        text: I18n.T("cancel"),
                        size: "small",
                        variant: "ghost",
                        disabled: removing,
                        onPress: view.Handler(() => cancelConfirm()),
                    }),
                    ui.button({
                        key: "confirm-delete",
                        text: I18n.T("confirm.delete"),
                        size: "small",
                        variant: "danger",
                        loading: removing,
                        onPress: view.Handler(() => deleteProject(project.id)),
                    }),
                ]),
            ],
        );
    }

    function directoryEmpty() {
        return ui.col(
            {
                key: "directory-empty",
                w: "full",
                gap: 2,
                px: 8,
                py: 7,
                radius: 8,
                fill: "bg-base",
                border: "border-weak",
                borderWidth: 1,
            },
            [
                ui.text(I18n.T("directoryEmpty"), {
                    key: "directory-empty-title",
                    size: 11,
                    lineHeight: 15,
                    color: "text-weak",
                }),
                ui.text(I18n.T("directoryEmpty.hint"), {
                    key: "directory-empty-hint",
                    size: 11,
                    lineHeight: 15,
                    color: "text-weaker",
                    wrap: true,
                }),
            ],
        );
    }

    function directoryRow(view, project, entry, index) {
        const noteKey = project.id + "\0" + entry.path;
        if (
            state.editing != null &&
            state.editing.kind === "note" &&
            state.editing.projectID === project.id &&
            state.editing.path === entry.path
        ) {
            const saving = state.pending === "note" && state.pendingKey === noteKey;
            return ui.col(
                {
                    key: "dir:" + index,
                    w: "full",
                    gap: 6,
                    px: 8,
                    py: 7,
                    radius: 8,
                    fill: "surface-2",
                    border: "border-base",
                    borderWidth: 1,
                },
                [
                    ui.row({ key: "note-head", w: "full", gap: 6, align: "center", minW: 0 }, [
                        iconTile("folder", { key: "note-icon", size: 20, radius: 6, iconSize: 12, fill: "surface-3" }),
                        pathText(entry.path, "note-path"),
                    ]),
                    ui.field({
                        key: "note-field",
                        editor: editor,
                        label: I18n.T("descriptionLabel"),
                        placeholder: I18n.T("descriptionPlaceholder"),
                        size: "small",
                        w: "full",
                        disabled: saving,
                        onSubmit: view.Handler((event) => saveNote(project.id, entry.path, fieldText(event))),
                    }),
                    ui.row({ key: "note-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                        ui.button({
                            key: "note-cancel",
                            text: I18n.T("cancel"),
                            size: "small",
                            variant: "ghost",
                            disabled: saving,
                            onPress: view.Handler(() => cancelEdit()),
                        }),
                        ui.button({
                            key: "note-save",
                            text: I18n.T("save"),
                            size: "small",
                            variant: "primary",
                            loading: saving,
                            onPress: view.Handler(() => saveNote(project.id, entry.path, editor.Text())),
                        }),
                    ]),
                ],
            );
        }
        if (
            state.confirming != null &&
            state.confirming.kind === "remove" &&
            state.confirming.projectID === project.id &&
            state.confirming.path === entry.path
        ) {
            const removing = state.pending === "remove" && state.pendingKey === noteKey;
            return ui.col(
                {
                    key: "dir:" + index,
                    w: "full",
                    gap: 6,
                    px: 8,
                    py: 7,
                    radius: 8,
                    fill: "status-danger-bg",
                    border: "border-weak",
                    borderWidth: 1,
                },
                [
                    ui.row({ key: "remove-head", w: "full", gap: 6, align: "center", minW: 0 }, [
                        iconTile("folder", { key: "remove-icon", size: 20, radius: 6, iconSize: 12, fill: "surface-2" }),
                        pathText(entry.path, "remove-path"),
                    ]),
                    ui.text(I18n.T("confirmRemove.body"), {
                        key: "remove-confirm-body",
                        size: 11,
                        lineHeight: 15,
                        color: "status-danger-strong",
                        wrap: true,
                    }),
                    ui.row({ key: "remove-confirm-actions", w: "full", gap: 6, align: "center", justify: "end" }, [
                        ui.button({
                            key: "remove-cancel",
                            text: I18n.T("cancel"),
                            size: "small",
                            variant: "ghost",
                            disabled: removing,
                            onPress: view.Handler(() => cancelConfirm()),
                        }),
                        ui.button({
                            key: "confirm-remove",
                            text: I18n.T("confirm.remove"),
                            size: "small",
                            variant: "danger",
                            loading: removing,
                            onPress: view.Handler(() => removeDirectory(project.id, entry.path)),
                        }),
                    ]),
                ],
            );
        }
        const busy = state.pending !== null;
        return ui.row(
            {
                key: "dir:" + index,
                w: "full",
                gap: 6,
                align: "center",
                px: 8,
                py: 5,
                radius: 8,
                fill: "surface-2",
                border: "border-weak",
                borderWidth: 1,
                hover: "surface-hover",
                hoverTransition: "instant",
            },
            [
                iconTile("folder", { key: "dir-icon", size: 20, radius: 6, iconSize: 12, fill: "surface-3" }),
                ui.col({ key: "dir-text", gap: 1, grow: 1, shrink: true, minW: 0 }, [
                    pathText(entry.path, "path"),
                    ui.text(entry.description ? entry.description : I18n.T("noDescription"), {
                        key: "description",
                        ...(entry.description ? { help: entry.description } : {}),
                        size: 11,
                        lineHeight: 14,
                        color: entry.description ? "text-weak" : "text-weaker",
                        truncate: true,
                        dir: "auto",
                        selectable: !!entry.description,
                    }),
                ]),
                ui.iconButton({
                    key: "edit-note",
                    icon: "pencil-line",
                    size: "small",
                    variant: "ghost-muted",
                    label: I18n.T("editDescription"),
                    help: I18n.T("editDescription"),
                    disabled: busy,
                    onPress: view.Handler(() => startEditNote(project.id, entry.path)),
                }),
                ui.iconButton({
                    key: "remove-directory",
                    icon: "outline-trash",
                    size: "small",
                    variant: "ghost-muted",
                    label: I18n.T("removeDirectory"),
                    help: I18n.T("removeDirectory"),
                    disabled: busy,
                    onPress: view.Handler(() => askRemoveDirectory(project.id, entry.path)),
                }),
            ],
        );
    }

    function addDirectoryRow(view, project) {
        const adding = state.pending === "add" && state.pendingKey === project.id;
        const busy = state.pending !== null;
        return ui.row(
            {
                key: "add-directory",
                role: "button",
                label: I18n.T("addDirectory"),
                w: "full",
                minH: 28,
                px: 8,
                py: 5,
                gap: 6,
                align: "center",
                radius: 8,
                border: "border-weak",
                borderWidth: 1,
                hover: "surface-hover",
                hoverTransition: "instant",
                disabled: busy,
                opacity: busy ? 0.6 : 1,
                onPress: view.Handler(() => addDirectory(project.id)),
            },
            [
                adding
                    ? ui.loader({ key: "add-loader", size: 13 })
                    : iconTile("folder-add-left", {
                          key: "add-icon-tile",
                          size: 20,
                          radius: 6,
                          iconSize: 12,
                          fill: "surface-2",
                      }),
                ui.text(I18n.T("addDirectory"), {
                    key: "add-text",
                    size: 12,
                    weight: "regular",
                    lineHeight: 16,
                    color: "text-weak",
                    truncate: true,
                    grow: 1,
                    shrink: true,
                    minW: 0,
                }),
            ],
        );
    }

    function projectCard(view, project) {
        const isCurrent = project.id === state.currentProjectID;
        const children = [];
        if (
            state.editing != null &&
            state.editing.kind === "rename" &&
            state.editing.projectID === project.id
        ) {
            children.push(renameForm(view, project));
        } else {
            children.push(projectHeaderRow(view, project));
        }
        if (
            state.confirming != null &&
            state.confirming.kind === "delete" &&
            state.confirming.projectID === project.id
        ) {
            children.push(deleteConfirmRow(view, project));
        }
        const directories = Array.isArray(project.directories) ? project.directories : [];
        if (directories.length === 0) {
            children.push(directoryEmpty());
        } else {
            const rows = [];
            for (let index = 0; index < directories.length; index += 1) {
                rows.push(directoryRow(view, project, directories[index], index));
            }
            children.push(ui.col({ key: "project-dirs", w: "full", gap: 4 }, rows));
        }
        children.push(addDirectoryRow(view, project));
        return ui.col(
            {
                key: "project:" + project.id,
                w: "full",
                gap: 6,
                pad: 10,
                radius: 10,
                fill: "surface-1",
                border: isCurrent ? "border-strong" : "border-weak",
                borderWidth: 1,
                ...(isCurrent ? { shadow: "raised" } : {}),
            },
            children,
        );
    }

    function buildPanel(view, props) {
        const content = [];
        if (state.loaded) content.push(statusBlock());
        if (state.loadError) {
            if (!state.loaded) content.push(loadErrorCard(view, state.loadError));
            else content.push(errorBanner("load-error", state.loadError));
        }
        if (state.actionError) content.push(errorBanner("action-error", state.actionError));

        if (!state.loaded) {
            if (state.loading) content.push(loadingCard());
        } else {
            const cards = [];
            if (state.editing != null && state.editing.kind === "create") {
                cards.push(newProjectForm(view));
            }
            if (state.projects.length === 0) {
                if (state.editing == null || state.editing.kind !== "create") {
                    cards.push(emptyCard(view));
                }
            } else {
                for (const project of state.projects) cards.push(projectCard(view, project));
            }
            content.push(ui.col({ key: "project-cards", w: "full", gap: 8 }, cards));
        }

        return ui.frame(
            {
                key: "projects-panel",
                direction: "col",
                w: "full",
                h: "full",
                fill: "bg-base",
                gap: 0,
                minH: 0,
            },
            [
                header(view),
                ui.col(
                    {
                        key: "project-list",
                        w: "full",
                        grow: 1,
                        minH: 0,
                        gap: 8,
                        px: 10,
                        py: 10,
                        scrollY: true,
                    },
                    content,
                ),
            ],
        );
    }
    ctx.AddPanel({
        id: PANEL_ID,
        title: I18n.T("panel.title"),
        description: I18n.T("panel.description"),
        icon: "folder",
        order: 33,
        width: 380,
        mobile: {
            title: I18n.T("panel.title"),
            order: 33,
            kind: "drawer",
            icon: "folder",
        },
        render: (view, props) => {
            const info = props || {};
            syncSession(info);
            const locale = I18n.Locale().id;
            const version = [
                changed.Version(),
                editor.Version(),
                locale,
                state.sessionId || "",
                state.sessionDirectory,
                state.loaded ? 1 : 0,
                state.loading ? 1 : 0,
                state.loadError || "",
                state.actionError || "",
                state.pending || "",
                state.pendingKey || "",
                state.editing
                    ? state.editing.kind + ":" + (state.editing.projectID || "") + ":" + (state.editing.path || "")
                    : "",
                state.confirming
                    ? state.confirming.kind + ":" + (state.confirming.projectID || "") + ":" + (state.confirming.path || "")
                    : "",
                state.currentProjectID || "",
                state.projects.length,
                info.sessionId || "",
                info.directory || "",
            ].join(":");
            return view.Memo("multi-root-panel", version, () => buildPanel(view, info));
        },
        onFocus: (props) => {
            if (disposed) return;
            const info = props || {};
            const sessionId = typeof info.sessionId === "string" ? info.sessionId : state.sessionId;
            if (sessionId === null || sessionId === undefined) return;
            if (state.sessionId === null || sessionId !== state.sessionId) return;
            if (typeof info.directory === "string" && info.directory) {
                state.sessionDirectory = info.directory;
            }
            refreshFromUI();
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        description: I18n.T("command.description"),
        keywords: "multi-root projects directories 项目 目录 附加",
        requiresSession: true,
        run: () => {
            Layout.TogglePanel(PANEL_ID);
        },
    });
});
