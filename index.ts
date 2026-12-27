import { randomUUID } from "node:crypto"
import { Plugin, Rpc } from "@opencode/plugin"
import { Schema } from "effect"
import {
  directoryIdentityKeys,
  ensurePermissions,
  locateDirectory,
  makeDirectoryEntry,
  normalizeDescriptionInput,
  pathKey,
  reconcilePermissions,
  resolveInputPath,
  serializeDirectories,
  type AdditionalDirectory,
  type SessionMetadata,
} from "./src/directories.ts"
import {
  PROJECTS_STORAGE_KEY,
  formatProjectDirectories,
  normalizeProjectName,
  normalizeStoredProjects,
  projectNameKey,
  readAppliedDirectories,
  resolveSessionProject,
  sameDirectoryTargets,
  serializeProjects,
  withAppliedDirectories,
  withoutAppliedDirectories,
  type Project,
} from "./src/projects.ts"

const DirectoryEntry = Schema.Struct({
  path: Schema.String,
  realPath: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
})

const ProjectEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  directories: Schema.Array(DirectoryEntry),
})

const CurrentProjectID = Schema.NullOr(Schema.String)

const SessionRpcInput = Schema.Struct({
  sessionID: Schema.String,
})

const ProjectStateRpcOutput = Schema.Struct({
  projects: Schema.Array(ProjectEntry),
  currentProjectID: CurrentProjectID,
})

const ProjectMutationRpcOutput = Schema.Struct({
  project: ProjectEntry,
  projects: Schema.Array(ProjectEntry),
  currentProjectID: CurrentProjectID,
})

const CreateProjectRpcInput = Schema.Struct({
  sessionID: Schema.String,
  name: Schema.String.annotate({
    description: "Display name of the new project. Leading and trailing whitespace is trimmed and inner whitespace collapsed.",
  }),
})

const RenameProjectRpcInput = Schema.Struct({
  sessionID: Schema.String,
  projectID: Schema.String,
  name: Schema.String.annotate({ description: "New display name for the project." }),
})

const DeleteProjectRpcInput = Schema.Struct({
  sessionID: Schema.String,
  projectID: Schema.String,
})

const AddDirectoryRpcInput = Schema.Struct({
  sessionID: Schema.String,
  projectID: Schema.String,
  path: Schema.String.annotate({
    description:
      "Directory to add to the project. Absolute path, or a path relative to the session's primary working directory. A leading ~ expands to the home directory.",
  }),
  description: Schema.optionalKey(Schema.String).annotate({
    description:
      "Optional note describing what this directory contains. Omit to keep an existing note; pass an empty string to clear it.",
  }),
})

const AddDirectoryRpcOutput = Schema.Struct({
  path: Schema.String,
  added: Schema.Boolean,
  updated: Schema.Boolean,
  project: ProjectEntry,
  projects: Schema.Array(ProjectEntry),
  currentProjectID: CurrentProjectID,
})

const RemoveDirectoryRpcInput = Schema.Struct({
  sessionID: Schema.String,
  projectID: Schema.String,
  path: Schema.String,
})

const RemoveDirectoryRpcOutput = Schema.Struct({
  path: Schema.String,
  project: ProjectEntry,
  projects: Schema.Array(ProjectEntry),
  currentProjectID: CurrentProjectID,
})

const RpcErrorSchema = Schema.toStandardSchemaV1(Schema.Null)

const RpcErrors = {
  session_not_found: RpcErrorSchema,
  project_not_found: RpcErrorSchema,
  duplicate_name: RpcErrorSchema,
  directory_in_use: RpcErrorSchema,
  invalid_name: RpcErrorSchema,
  invalid_path: RpcErrorSchema,
  not_found: RpcErrorSchema,
  failed: RpcErrorSchema,
} as const

/** RPC contract consumed by the GUI half (`gui/init.js`). */
export const multiRootRpc = Rpc.define({
  id: "opencode.multi-root",
  methods: {
    state: {
      input: Schema.toStandardSchemaV1(SessionRpcInput),
      output: Schema.toStandardSchemaV1(ProjectStateRpcOutput),
      errors: RpcErrors,
    },
    createProject: {
      input: Schema.toStandardSchemaV1(CreateProjectRpcInput),
      output: Schema.toStandardSchemaV1(ProjectMutationRpcOutput),
      errors: RpcErrors,
    },
    renameProject: {
      input: Schema.toStandardSchemaV1(RenameProjectRpcInput),
      output: Schema.toStandardSchemaV1(ProjectMutationRpcOutput),
      errors: RpcErrors,
    },
    deleteProject: {
      input: Schema.toStandardSchemaV1(DeleteProjectRpcInput),
      output: Schema.toStandardSchemaV1(ProjectStateRpcOutput),
      errors: RpcErrors,
    },
    addDirectory: {
      input: Schema.toStandardSchemaV1(AddDirectoryRpcInput),
      output: Schema.toStandardSchemaV1(AddDirectoryRpcOutput),
      errors: RpcErrors,
    },
    removeDirectory: {
      input: Schema.toStandardSchemaV1(RemoveDirectoryRpcInput),
      output: Schema.toStandardSchemaV1(RemoveDirectoryRpcOutput),
      errors: RpcErrors,
    },
  },
  events: {},
})

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

function createSerialQueue() {
  let tail: Promise<void> = Promise.resolve()
  return function run<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task, task)
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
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

    // Serialize all project list read-modify-write operations.
    const withProjectsLock = createSerialQueue()

    async function loadProjects(): Promise<Project[]> {
      return normalizeStoredProjects(await ctx.storage.get(PROJECTS_STORAGE_KEY))
    }

    async function saveProjects(projects: readonly Project[]): Promise<void> {
      await ctx.storage.set(PROJECTS_STORAGE_KEY, serializeProjects(projects))
    }

    async function currentProjectIDFor(
      projects: readonly Project[],
      sessionDirectory: string,
    ): Promise<string | null> {
      const resolved = await resolveSessionProject(projects, sessionDirectory)
      return resolved?.project.id ?? null
    }

    function validateProjectName(
      projects: readonly Project[],
      value: string,
      exceptID?: string,
    ):
      | { readonly ok: true; readonly name: string }
      | { readonly ok: false; readonly code: "invalid_name" | "duplicate_name"; readonly message: string } {
      const name = normalizeProjectName(value)
      if (!name) {
        return { ok: false, code: "invalid_name", message: "Project name must not be empty." }
      }
      const key = projectNameKey(name)
      const duplicate = projects.find(
        (project) => project.id !== exceptID && projectNameKey(project.name) === key,
      )
      if (duplicate) {
        return {
          ok: false,
          code: "duplicate_name",
          message: `A project named "${duplicate.name}" already exists.`,
        }
      }
      return { ok: true, name }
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

    // Make project directories visible to the model on every request that builds a system prompt.
    const injectContext = async (event: HookEvent) => {
      const snapshot = await withSessionLock(event.sessionID, async () => {
        let session: SessionSnapshot
        try {
          session = await ctx.session.get({ sessionID: event.sessionID })
        } catch {
          return undefined
        }

        let projects: Project[]
        try {
          projects = await loadProjects()
        } catch {
          return undefined
        }

        const resolved = await resolveSessionProject(projects, session.location.directory)
        const next = resolved?.directories ?? []
        const previous = readAppliedDirectories(session.metadata)
        const changed = !sameDirectoryTargets(previous, next)

        try {
          if (changed) {
            const permissions = reconcilePermissions(session.permissions, previous, next)
            const metadata =
              next.length > 0
                ? withAppliedDirectories(session.metadata, next)
                : withoutAppliedDirectories(session.metadata)
            await ctx.session.update({
              sessionID: event.sessionID,
              metadata: metadata as SessionMetadata,
              permissions,
            })
          } else if (next.length > 0) {
            const permissions = ensurePermissions(session.permissions, next)
            if (permissions) {
              await ctx.session.update({ sessionID: event.sessionID, permissions })
            }
          }
        } catch {
          // Do not fail the prompt if the session cannot be updated; the context block still helps.
        }

        if (!resolved || next.length === 0) return undefined
        return { projectName: resolved.project.name, directories: next, primary: session.location.directory }
      })
      if (!snapshot) return

      event.system.push({
        type: "text",
        text: formatProjectDirectories(snapshot.directories, snapshot.primary, snapshot.projectName),
      })
    }

    await ctx.session.hook("context", injectContext)
    await ctx.session.hook("compaction", injectContext)
    await ctx.session.hook("generate", injectContext)

    await ctx.rpc.register(multiRootRpc, {
      state: async (input, context) => {
        const loaded = await loadSession(input.sessionID)
        if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
        let projects: Project[]
        try {
          projects = await loadProjects()
        } catch (error) {
          return context.error("failed", errorMessage(error, "Unable to load projects."), null)
        }
        const currentProjectID = await currentProjectIDFor(projects, loaded.session.location.directory)
        return { projects, currentProjectID }
      },
      createProject: async (input, context) => {
        return withProjectsLock(async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
          let projects: Project[]
          try {
            projects = await loadProjects()
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to load projects."), null)
          }
          const validated = validateProjectName(projects, input.name)
          if (!validated.ok) return context.error(validated.code, validated.message, null)
          const created: Project = { id: randomUUID(), name: validated.name, directories: [] }
          const next = [...projects, created]
          try {
            await saveProjects(next)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to save projects."), null)
          }
          const currentProjectID = await currentProjectIDFor(next, loaded.session.location.directory)
          return { project: created, projects: next, currentProjectID }
        })
      },
      renameProject: async (input, context) => {
        return withProjectsLock(async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
          let projects: Project[]
          try {
            projects = await loadProjects()
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to load projects."), null)
          }
          const project = projects.find((entry) => entry.id === input.projectID)
          if (!project) {
            return context.error("project_not_found", `Project not found: ${input.projectID}`, null)
          }
          const validated = validateProjectName(projects, input.name, project.id)
          if (!validated.ok) return context.error(validated.code, validated.message, null)
          const next = projects.map((entry) =>
            entry.id === project.id ? { ...entry, name: validated.name } : entry,
          )
          try {
            await saveProjects(next)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to save projects."), null)
          }
          const updated = next.find((entry) => entry.id === project.id)!
          const currentProjectID = await currentProjectIDFor(next, loaded.session.location.directory)
          return { project: updated, projects: next, currentProjectID }
        })
      },
      deleteProject: async (input, context) => {
        return withProjectsLock(async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
          let projects: Project[]
          try {
            projects = await loadProjects()
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to load projects."), null)
          }
          if (!projects.some((entry) => entry.id === input.projectID)) {
            return context.error("project_not_found", `Project not found: ${input.projectID}`, null)
          }
          const next = projects.filter((entry) => entry.id !== input.projectID)
          try {
            await saveProjects(next)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to save projects."), null)
          }
          const currentProjectID = await currentProjectIDFor(next, loaded.session.location.directory)
          return { projects: next, currentProjectID }
        })
      },
      addDirectory: async (input, context) => {
        return withProjectsLock(async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
          let projects: Project[]
          try {
            projects = await loadProjects()
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to load projects."), null)
          }
          const project = projects.find((entry) => entry.id === input.projectID)
          if (!project) {
            return context.error("project_not_found", `Project not found: ${input.projectID}`, null)
          }

          let located
          try {
            located = await locateDirectory(input.path, loaded.session.location.directory)
          } catch (error) {
            return context.error("invalid_path", errorMessage(error, "Invalid directory path."), null)
          }
          const candidate = makeDirectoryEntry(located.path, located.realPath)
          const candidateKeys = directoryIdentityKeys(candidate)

          const owner = projects.find(
            (entry) =>
              entry.id !== project.id &&
              entry.directories.some((directory) =>
                directoryIdentityKeys(directory).some((key) => candidateKeys.includes(key)),
              ),
          )
          if (owner) {
            return context.error(
              "directory_in_use",
              `Directory ${located.path} already belongs to project "${owner.name}".`,
              null,
            )
          }

          const existingIndex = project.directories.findIndex((directory) =>
            directoryIdentityKeys(directory).some((key) => candidateKeys.includes(key)),
          )
          let updatedProject: Project
          let added = false
          let updated = false
          let resultPath = located.path
          if (existingIndex !== -1) {
            const existing = project.directories[existingIndex]!
            resultPath = existing.path
            const nextDescription =
              input.description === undefined
                ? existing.description
                : normalizeDescriptionInput(input.description)
            if (nextDescription === existing.description) {
              updatedProject = project
            } else {
              const replacement = makeDirectoryEntry(existing.path, existing.realPath, nextDescription)
              updatedProject = {
                ...project,
                directories: project.directories.map((directory, index) =>
                  index === existingIndex ? replacement : directory,
                ),
              }
              updated = true
            }
          } else {
            const entry = makeDirectoryEntry(
              located.path,
              located.realPath,
              input.description === undefined ? undefined : normalizeDescriptionInput(input.description),
            )
            updatedProject = { ...project, directories: [...project.directories, entry] }
            added = true
          }

          let next = projects
          if (added || updated) {
            next = projects.map((entry) => (entry.id === project.id ? updatedProject : entry))
            try {
              await saveProjects(next)
            } catch (error) {
              return context.error("failed", errorMessage(error, "Unable to save projects."), null)
            }
          }
          const currentProjectID = await currentProjectIDFor(next, loaded.session.location.directory)
          return {
            path: resultPath,
            added,
            updated,
            project: updatedProject,
            projects: next,
            currentProjectID,
          }
        })
      },
      removeDirectory: async (input, context) => {
        return withProjectsLock(async () => {
          const loaded = await loadSession(input.sessionID)
          if (!loaded.ok) return context.error("session_not_found", loaded.message, null)
          let projects: Project[]
          try {
            projects = await loadProjects()
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to load projects."), null)
          }
          const project = projects.find((entry) => entry.id === input.projectID)
          if (!project) {
            return context.error("project_not_found", `Project not found: ${input.projectID}`, null)
          }
          if (project.directories.length === 0) {
            return context.error("not_found", "This project has no directories to remove.", null)
          }

          let lexical: string
          try {
            lexical = resolveInputPath(input.path, loaded.session.location.directory)
          } catch (error) {
            return context.error("invalid_path", errorMessage(error, "Invalid directory path."), null)
          }
          const keys = new Set<string>([pathKey(lexical)])
          try {
            const located = await locateDirectory(input.path, loaded.session.location.directory)
            keys.add(pathKey(located.path))
            keys.add(pathKey(located.realPath))
          } catch {
            // Allow removing a stored directory that no longer exists on disk.
          }
          const index = project.directories.findIndex((directory) =>
            directoryIdentityKeys(directory).some((key) => keys.has(key)),
          )
          if (index === -1) {
            const list = project.directories.map((entry) => entry.path).join(", ")
            return context.error(
              "not_found",
              `Directory not found in project "${project.name}": ${lexical}. Current directories: ${list}`,
              null,
            )
          }

          const removed = project.directories[index]!
          const updatedProject: Project = {
            ...project,
            directories: project.directories.filter((_, item) => item !== index),
          }
          const next = projects.map((entry) => (entry.id === project.id ? updatedProject : entry))
          try {
            await saveProjects(next)
          } catch (error) {
            return context.error("failed", errorMessage(error, "Unable to save projects."), null)
          }
          const currentProjectID = await currentProjectIDFor(next, loaded.session.location.directory)
          return {
            path: removed.path,
            project: updatedProject,
            projects: next,
            currentProjectID,
          }
        })
      },
    })
  },
})
