import { Plugin, Rpc } from "@opencode/plugin"
import { Schema } from "effect"
import {
  METADATA_KEY,
  directoryIdentityKeys,
  ensurePermissions,
  formatAdditionalDirectories,
  locateDirectory,
  makeDirectoryEntry,
  normalizeDescriptionInput,
  pathKey,
  readAdditionalDirectories,
  reconcilePermissions,
  resolveInputPath,
  serializeDirectories,
  type AdditionalDirectory,
  type SessionMetadata,
} from "./src/directories.ts"

const DirectoryEntry = Schema.Struct({
  path: Schema.String,
  realPath: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
})

// RPC transports standard schemas; wrap Effect schemas so the host can validate input and encode output.
const ListDirectoriesRpcInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    sessionID: Schema.String,
  }),
)

const ListDirectoriesRpcOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    directories: Schema.Array(DirectoryEntry),
  }),
)

const AddDirectoryRpcInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    sessionID: Schema.String,
    path: Schema.String.annotate({
      description:
        "Directory to add. Absolute path, or a path relative to the session's primary working directory. A leading ~ expands to the home directory.",
    }),
    description: Schema.optionalKey(Schema.String).annotate({
      description: "Optional short note describing what this repository or directory contains. An empty string clears it.",
    }),
  }),
)

const AddDirectoryRpcOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    added: Schema.Boolean,
    updated: Schema.Boolean,
    directories: Schema.Array(DirectoryEntry),
  }),
)

const RemoveDirectoryRpcInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    sessionID: Schema.String,
    path: Schema.String,
  }),
)

const RemoveDirectoryRpcOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    directories: Schema.Array(DirectoryEntry),
  }),
)

const RpcErrorSchema = Schema.toStandardSchemaV1(Schema.Null)

const RpcErrors = {
  session_not_found: RpcErrorSchema,
  invalid_path: RpcErrorSchema,
  primary_directory: RpcErrorSchema,
  not_found: RpcErrorSchema,
  failed: RpcErrorSchema,
} as const

/** RPC contract consumed by the GUI half (`gui/init.js`). */
export const multiRootRpc = Rpc.define({
  id: "opencode.multi-root",
  methods: {
    list: {
      input: ListDirectoriesRpcInput,
      output: ListDirectoriesRpcOutput,
      errors: RpcErrors,
    },
    add: {
      input: AddDirectoryRpcInput,
      output: AddDirectoryRpcOutput,
      errors: RpcErrors,
    },
    remove: {
      input: RemoveDirectoryRpcInput,
      output: RemoveDirectoryRpcOutput,
      errors: RpcErrors,
    },
  },
  events: {},
})

const AddDirectoryInput = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "Directory to add. Absolute path, or a path relative to the session's primary working directory. A leading ~ expands to the home directory.",
  }),
  description: Schema.optionalKey(Schema.String).annotate({
    description: "Optional short note describing what this repository or directory contains.",
  }),
})

const RemoveDirectoryInput = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path of the additional directory to remove, as listed in the session's additional directories.",
  }),
})

const ADD_DIRECTORY_DESCRIPTION = `Add another directory or repository root to the current session so its files can be read, searched, and modified with the built-in tools.

Call this only when the user explicitly asks to add or include another directory or repository in this session. The path may be absolute or relative to the session's primary working directory. After it succeeds, use absolute paths under the new root with read, glob, grep, edit, write, and patch; for shell commands, pass the root as workdir or prefix the command with cd "<root>" && ...`

const REMOVE_DIRECTORY_DESCRIPTION = `Remove an additional directory root from the current session and revoke the access added for it.

Call this only when the user explicitly asks to remove a directory or repository from this session. The primary working directory cannot be removed.`

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

function missingRemoveMessage(path: string, previous: readonly AdditionalDirectory[]): string {
  return `Additional directory not found: ${path}. Current additional directories: ${previous.map((entry) => entry.path).join(", ")}`
}

export default Plugin.define({
  id: "opencode.multi-root",
  async setup(ctx) {
    type SessionSnapshot = Awaited<ReturnType<typeof ctx.session.get>>

    interface HookEvent {
      readonly sessionID: SessionID
      readonly system: Array<{ type: "text"; text: string }>
    }

    // Serialize metadata/permission updates per session so parallel tool calls cannot overwrite each other.
    const queues = new Map<string, Promise<void>>()
    function withSessionLock<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
      const previous = queues.get(sessionID) ?? Promise.resolve()
      const result = previous.then(task, task)
      const settled = result.then(
        () => undefined,
        () => undefined,
      )
      queues.set(sessionID, settled)
      void settled.then(() => {
        if (queues.get(sessionID) === settled) queues.delete(sessionID)
      })
      return result
    }

    interface AuthorizeAction {
      readonly path: string
      readonly description?: string
    }
    type Authorizer = (action: AuthorizeAction) => Promise<void>

    type PreparedAdd =
      | { readonly kind: "primary"; readonly path: string }
      | { readonly kind: "unchanged"; readonly entry: AdditionalDirectory; readonly previous: AdditionalDirectory[] }
      | {
          readonly kind: "updated"
          readonly entry: AdditionalDirectory
          readonly previous: AdditionalDirectory[]
          readonly next: AdditionalDirectory[]
        }
      | {
          readonly kind: "added"
          readonly entry: AdditionalDirectory
          readonly previous: AdditionalDirectory[]
          readonly next: AdditionalDirectory[]
        }

    type AddOutcome =
      | { readonly status: "primary"; readonly path: string }
      | {
          readonly status: "unchanged" | "updated" | "added"
          readonly path: string
          readonly directories: AdditionalDirectory[]
        }

    async function prepareAdd(
      session: SessionSnapshot,
      pathInput: string,
      descriptionInput: string | undefined,
    ): Promise<PreparedAdd> {
      const primary = session.location.directory
      const previous = readAdditionalDirectories(session.metadata)
      const located = await locateDirectory(pathInput, primary)
      const description = normalizeDescriptionInput(descriptionInput)
      const candidate = makeDirectoryEntry(located.path, located.realPath, description)
      const candidateKeys = directoryIdentityKeys(candidate)

      let primaryKeys: string[]
      try {
        const locatedPrimary = await locateDirectory(primary, primary)
        primaryKeys = directoryIdentityKeys(makeDirectoryEntry(locatedPrimary.path, locatedPrimary.realPath))
      } catch {
        primaryKeys = [pathKey(primary)]
      }
      if (candidateKeys.some((key) => primaryKeys.includes(key))) {
        return { kind: "primary", path: located.path }
      }

      const existingIndex = previous.findIndex((entry) => {
        const keys = directoryIdentityKeys(entry)
        return candidateKeys.some((key) => keys.includes(key))
      })

      if (existingIndex !== -1) {
        const existing = previous[existingIndex]!
        if (description === existing.description) {
          return { kind: "unchanged", entry: existing, previous }
        }
        const updated = makeDirectoryEntry(existing.path, existing.realPath, description)
        const next = previous.map((entry, index) => (index === existingIndex ? updated : entry))
        return { kind: "updated", entry: updated, previous, next }
      }

      return { kind: "added", entry: candidate, previous, next: [...previous, candidate] }
    }

    async function commitAdd(
      sessionID: string,
      session: SessionSnapshot,
      prepared: PreparedAdd,
      authorize?: Authorizer,
    ): Promise<AddOutcome> {
      if (prepared.kind === "primary") {
        return { status: "primary", path: prepared.path }
      }
      if (prepared.kind === "unchanged") {
        const permissions = ensurePermissions(session.permissions, prepared.previous)
        if (permissions) {
          await ctx.session.update({ sessionID, permissions })
        }
        return { status: "unchanged", path: prepared.entry.path, directories: prepared.previous }
      }

      await authorize?.({ path: prepared.entry.path, description: prepared.entry.description })
      const permissions = reconcilePermissions(session.permissions, prepared.previous, prepared.next)
      const metadata: SessionMetadata = {
        ...(session.metadata ?? {}),
        [METADATA_KEY]: serializeDirectories(prepared.next),
      }
      await ctx.session.update({ sessionID, metadata, permissions })
      return { status: prepared.kind, path: prepared.entry.path, directories: prepared.next }
    }

    type PreparedRemove =
      | { readonly kind: "empty" }
      | { readonly kind: "missing"; readonly path: string; readonly previous: AdditionalDirectory[] }
      | {
          readonly kind: "found"
          readonly removed: AdditionalDirectory
          readonly previous: AdditionalDirectory[]
          readonly next: AdditionalDirectory[]
        }

    type RemoveOutcome =
      | { readonly status: "empty" }
      | { readonly status: "missing"; readonly message: string }
      | { readonly status: "removed"; readonly path: string; readonly directories: AdditionalDirectory[] }

    async function prepareRemove(session: SessionSnapshot, pathInput: string): Promise<PreparedRemove> {
      const primary = session.location.directory
      const previous = readAdditionalDirectories(session.metadata)
      if (previous.length === 0) {
        return { kind: "empty" }
      }

      const lexical = resolveInputPath(pathInput, primary)
      const keys = new Set<string>([pathKey(lexical)])
      try {
        const located = await locateDirectory(pathInput, primary)
        keys.add(pathKey(located.path))
        keys.add(pathKey(located.realPath))
      } catch {
        // Allow removing a stored directory that no longer exists on disk.
      }
      const index = previous.findIndex((entry) =>
        directoryIdentityKeys(entry).some((key) => keys.has(key)),
      )
      if (index === -1) {
        return { kind: "missing", path: lexical, previous }
      }

      const removed = previous[index]!
      return {
        kind: "found",
        removed,
        previous,
        next: previous.filter((_, item) => item !== index),
      }
    }

    async function commitRemove(
      sessionID: string,
      session: SessionSnapshot,
      prepared: PreparedRemove,
      authorize?: Authorizer,
    ): Promise<RemoveOutcome> {
      if (prepared.kind === "empty") {
        return { status: "empty" }
      }
      if (prepared.kind === "missing") {
        return { status: "missing", message: missingRemoveMessage(prepared.path, prepared.previous) }
      }

      await authorize?.({ path: prepared.removed.path })
      const permissions = reconcilePermissions(session.permissions, prepared.previous, prepared.next)
      const metadata: Record<string, unknown> = { ...(session.metadata ?? {}) }
      if (prepared.next.length > 0) metadata[METADATA_KEY] = serializeDirectories(prepared.next)
      else delete metadata[METADATA_KEY]
      await ctx.session.update({
        sessionID,
        metadata: metadata as SessionMetadata,
        permissions,
      })
      return { status: "removed", path: prepared.removed.path, directories: prepared.next }
    }

    async function loadSession(
      sessionID: string,
    ): Promise<{ ok: true; session: SessionSnapshot } | { ok: false; message: string }> {
      try {
        return { ok: true, session: await ctx.session.get({ sessionID }) }
      } catch (error) {
        return { ok: false, message: errorMessage(error, `Session not found: ${sessionID}`) }
      }
    }

    // Make additional roots visible to the model on every request that builds a system prompt.
    const injectContext = async (event: HookEvent) => {
      const snapshot = await withSessionLock(event.sessionID, async () => {
        let session
        try {
          session = await ctx.session.get({ sessionID: event.sessionID })
        } catch {
          return undefined
        }
        const directories = readAdditionalDirectories(session.metadata)
        if (directories.length === 0) return undefined

        // Children and forks inherit metadata; make sure this session's permission rules cover it too.
        const permissions = ensurePermissions(session.permissions, directories)
        if (permissions) {
          try {
            await ctx.session.update({ sessionID: event.sessionID, permissions })
          } catch {
            // Do not fail the prompt if the session cannot be updated; the context block still helps.
          }
        }
        return { directories, primary: session.location.directory }
      })
      if (!snapshot) return

      event.system.push({
        type: "text",
        text: formatAdditionalDirectories(snapshot.directories, snapshot.primary),
      })
    }

    await ctx.session.hook("context", injectContext)
    await ctx.session.hook("compaction", injectContext)
    await ctx.session.hook("generate", injectContext)

    await ctx.tool.transform((tools) => {
      tools.add({
        name: "add_directory",
        description: ADD_DIRECTORY_DESCRIPTION,
        input: AddDirectoryInput,
        options: { codemode: false, permission: "add_directory" },
        execute: async (input, context) => {
          return withSessionLock(context.sessionID, async () => {
            const session = await ctx.session.get({ sessionID: context.sessionID })
            const prepared = await prepareAdd(session, input.path, input.description)
            const outcome = await commitAdd(context.sessionID, session, prepared, async (action) => {
              await ctx.permission.assert({
                sessionID: context.sessionID,
                action: "add_directory",
                resources: [action.path],
                save: [action.path],
                metadata: { path: action.path, ...(action.description ? { description: action.description } : {}) },
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })
            })

            switch (outcome.status) {
              case "primary":
                return {
                  content: `${outcome.path} is already the session's primary working directory. No additional directory was added.`,
                  metadata: { path: outcome.path, added: false },
                }
              case "unchanged":
                return {
                  content: `${outcome.path} is already an additional directory in this session.`,
                  metadata: {
                    path: outcome.path,
                    added: false,
                    directories: outcome.directories.map((entry) => entry.path),
                  },
                }
              case "updated":
                return {
                  content: `Updated the description for additional directory ${outcome.path}.`,
                  metadata: {
                    path: outcome.path,
                    added: false,
                    directories: outcome.directories.map((entry) => entry.path),
                  },
                }
              case "added":
                return {
                  content: `Added additional directory ${outcome.path} to this session. Use absolute paths under this root with read, glob, grep, edit, write, and patch, and pass it as workdir for shell commands.`,
                  metadata: {
                    path: outcome.path,
                    added: true,
                    directories: outcome.directories.map((entry) => entry.path),
                  },
                }
            }
          })
        },
      })

      tools.add({
        name: "remove_directory",
        description: REMOVE_DIRECTORY_DESCRIPTION,
        input: RemoveDirectoryInput,
        options: { codemode: false, permission: "remove_directory" },
        execute: async (input, context) => {
          return withSessionLock(context.sessionID, async () => {
            const session = await ctx.session.get({ sessionID: context.sessionID })
            const prepared = await prepareRemove(session, input.path)
            if (prepared.kind === "empty") {
              throw new Error("This session has no additional directories to remove.")
            }
            const outcome = await commitRemove(context.sessionID, session, prepared, async (action) => {
              await ctx.permission.assert({
                sessionID: context.sessionID,
                action: "remove_directory",
                resources: [action.path],
                save: [action.path],
                metadata: { path: action.path },
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })
            })
            if (outcome.status === "empty") {
              throw new Error("This session has no additional directories to remove.")
            }
            if (outcome.status === "missing") {
              throw new Error(outcome.message)
            }
            return {
              content: `Removed additional directory ${outcome.path} from this session.`,
              metadata: {
                path: outcome.path,
                directories: outcome.directories.map((entry) => entry.path),
              },
            }
          })
        },
      })
    })

    await ctx.rpc.register(multiRootRpc, {
      list: async (input, context) => {
        return withSessionLock(input.sessionID, async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) {
            return context.error("session_not_found", loaded.message, null)
          }
          return { directories: readAdditionalDirectories(loaded.session.metadata) }
        })
      },
      add: async (input, context) => {
        return withSessionLock(input.sessionID, async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) {
            return context.error("session_not_found", loaded.message, null)
          }
          const session = loaded.session

          let prepared: PreparedAdd
          try {
            prepared = await prepareAdd(session, input.path, input.description)
          } catch (error) {
            return context.error("invalid_path", errorMessage(error, "Invalid directory path."), null)
          }
          if (prepared.kind === "primary") {
            return context.error(
              "primary_directory",
              `${prepared.path} is already the session's primary working directory.`,
              null,
            )
          }

          let outcome: AddOutcome
          try {
            outcome = await commitAdd(input.sessionID, session, prepared)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to update the session."), null)
          }
          if (outcome.status === "primary") {
            return context.error(
              "primary_directory",
              `${outcome.path} is already the session's primary working directory.`,
              null,
            )
          }
          return {
            path: outcome.path,
            added: outcome.status === "added",
            updated: outcome.status === "updated",
            directories: outcome.directories,
          }
        })
      },
      remove: async (input, context) => {
        return withSessionLock(input.sessionID, async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) {
            return context.error("session_not_found", loaded.message, null)
          }
          const session = loaded.session

          let prepared: PreparedRemove
          try {
            prepared = await prepareRemove(session, input.path)
          } catch (error) {
            return context.error("invalid_path", errorMessage(error, "Invalid directory path."), null)
          }
          if (prepared.kind === "empty") {
            return context.error("not_found", "This session has no additional directories to remove.", null)
          }

          let outcome: RemoveOutcome
          try {
            outcome = await commitRemove(input.sessionID, session, prepared)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to update the session."), null)
          }
          if (outcome.status === "empty") {
            return context.error("not_found", "This session has no additional directories to remove.", null)
          }
          if (outcome.status === "missing") {
            return context.error("not_found", outcome.message, null)
          }
          return { path: outcome.path, directories: outcome.directories }
        })
      },
    })
  },
})
