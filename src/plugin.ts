import type { Plugin, PluginOptions } from "@opencode/plugin"
import { AcpClient, choosePermission, type AcpClientOptions, type PermissionOutcome } from "./acp/client"
import { AcpRpcError, AUTH_CHECK_RETRYABLE_CODE, type AcpMcpServer, type PermissionRequest } from "./acp/types"
import { createCatalog, discoverOnce, readCatalog, serializeCatalog } from "./catalog"
import { readCatalogueLimits, readHiddenModels } from "./home-catalog"
import { KIND_HEADER, PROVIDER_ID as MODEL_PROVIDER, SESSION_HEADER, VibeLanguageModel } from "./model"
import { DEFAULT_CATALOG, PROVIDER_ID, PROVIDER_NAME, PROVIDER_PACKAGE, toModel, type CatalogModel } from "./models"
import { probeCatalog, disambiguateNames } from "./probe"
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { install, peek, resolve, runtimeKey, type Runtime } from "./runtime"
import { VibeRetryableError, VibeSessions } from "./sessions"
import type { SessionRecord } from "./sync/decide"

type VibePlugin = Plugin.Plugin

export const PLUGIN_ID = "opencode-with-vibe"

const CATALOG_KEY = "catalog.v2"

/** Top-level entries of the real Vibe home that are volatile (locks, logs, caches) and must never be mirrored. */
const VOLATILE_HOME_ENTRIES = new Set(["logs", "cache", "locks", "skills-registry-cache"])

/**
 * Builds the `VIBE_HOME` a discovery probe runs against by mirroring the user's real Vibe home into a scratch
 * directory. The probe must never touch the real home (a probe run switches `active_model` in `config.toml`), but an
 * empty home reports a reduced model list, so the full state (minus volatile entries) is copied instead. The real
 * home is read-only here; only the copy is written to by the probe. Returns undefined when the real home is absent or
 * the copy fails, in which case the caller falls back to a fresh empty temp home.
 */
export function mirrorProbeHome(): string | undefined {
  const realHome = process.env.VIBE_HOME ?? join(homedir(), ".vibe")
  if (!existsSync(realHome)) return undefined
  const destination = mkdtempSync(join(tmpdir(), "opencode-vibe-probe-"))
  try {
    cpSync(realHome, destination, {
      recursive: true,
      filter: (source) => {
        // Sockets and pipes cannot be copied; skip them alongside locks and known volatile directories.
        try {
          const stats = statSync(source)
          if (!stats.isDirectory() && !stats.isFile()) return false
        } catch {
          return false
        }
        const relative = source.slice(realHome.length).replace(/^[\\/]+/, "")
        if (relative === "") return true
        const top = relative.split(/[\\/]/)[0]!
        if (VOLATILE_HOME_ENTRIES.has(top)) return false
        if (relative.split(/[\\/]/).some((part) => part.endsWith(".lock"))) return false
        return true
      },
    })
    return destination
  } catch {
    rmSync(destination, { recursive: true, force: true })
    return undefined
  }
}

/** Plugin options, as written in `opencode.jsonc` (`{ "package": "...", "options": { ... } }`). */
export interface VibeOptions {
  /**
   * How to answer Vibe's permission requests: `allow` (default) auto-approves each one with a one-time
   * approval, `deny` rejects them, `ask` routes them through OpenCode's own permission prompt.
   */
  permission?: "allow" | "deny" | "ask"
  /** Default Vibe session mode applied on new and resumed conversations (ask | accept-edits | smart-approve | auto-approve). */
  mode?: string
  /** Route title generation to this Vibe model id instead of the active chat model. */
  titleModel?: string
  /**
   * `vibe-acp` executable to spawn. Overrides the `VIBE_ACP_BIN` env var. When neither is set, the
   * `uv tool` location (`~/.local/bin/vibe-acp`) is preferred over a PATH lookup, because GUI-launched
   * OpenCode often lacks `~/.local/bin` on PATH.
   */
  command?: string
  /**
   * Home directory for Vibe state used by model discovery probe only. When omitted, the real home is mirrored into a
   * temp dir (volatile entries excluded) so the probe sees the full model list without mutating the real config.
   */
  probeHome?: string
  /** Log ACP traffic, extension notifications and internal decisions to stderr (prefixed `[opencode-with-vibe]`). */
  debug?: boolean
}

export function readOptions(raw: PluginOptions | undefined): VibeOptions {
  const options = raw as VibeOptions | undefined
  return {
    permission: options?.permission === "deny" || options?.permission === "ask" ? options.permission : "allow",
    command: typeof options?.command === "string" ? options.command : undefined,
    probeHome: typeof options?.probeHome === "string" ? options.probeHome : undefined,
    debug: options?.debug === true,
    mode: typeof options?.mode === "string" ? options.mode : undefined,
    titleModel: typeof options?.titleModel === "string" ? options.titleModel : undefined,
  }
}

/**
 * Picks the `vibe-acp` executable: the `command` option, then `VIBE_ACP_BIN`, then the `uv tool` install
 * location when it exists (GUI-launched OpenCode often misses it on PATH), else a bare `vibe-acp` via PATH.
 */
export function resolveVibeAcpCommand(option: string | undefined): string {
  const configured = option ?? process.env.VIBE_ACP_BIN
  if (configured) return configured
  const localBin = join(homedir(), ".local", "bin", "vibe-acp")
  return existsSync(localBin) ? localBin : "vibe-acp"
}

/** Structural view of OpenCode's MCP server configs (from `ctx.mcp.transform`), enough to serialize for ACP. */
export type McpServerLike =
  | { type: "remote"; url: string; headers?: Record<string, string>; oauth?: unknown; disabled?: boolean }
  | { type: "local"; command: readonly string[]; environment?: Record<string, string>; disabled?: boolean }

const pairs = (record: Record<string, string> | undefined) => Object.entries(record ?? {}).map(([name, value]) => ({ name, value }))

/**
 * Serializes OpenCode's MCP servers into ACP wire format for `session/new` / `session/resume` (vibe-acp 3.2+):
 * remote servers become `{ type: "http", name, url, headers: [{name, value}] }`, local stdio servers
 * `{ name, command, args, env: [{name, value}] }`. Disabled servers, OAuth remotes and empty commands are skipped.
 */
export function toAcpMcpServers(entries: readonly (readonly [string, McpServerLike])[]): AcpMcpServer[] {
  const servers: AcpMcpServer[] = []
  for (const [name, config] of entries) {
    if (config.disabled) continue
    if (config.type === "remote") {
      if (config.oauth) continue
      servers.push({ type: "http", name, url: config.url, headers: pairs(config.headers) })
    } else if (config.command.length > 0) {
      servers.push({ name, command: config.command[0]!, args: [...config.command.slice(1)], env: pairs(config.environment) })
    }
  }
  return servers
}

export interface PluginDependencies {
  /** How the vibe-acp process wrapper is built. Tests substitute a scripted fake agent. */
  createClient?: (options: AcpClientOptions) => AcpClient
}

/**
 * OpenCode retry policy: pre-delivery retryable failures (resume unverified, sign-in not checkable right now)
 * sent nothing to the model, so a bounded retry is safe; everything else must not replay (side effects).
 */
export function retryDecision(error: unknown, attempt: number): { retry: true; delay: number } | { retry: false } {
  const retryable =
    error instanceof VibeRetryableError ||
    (error instanceof AcpRpcError && error.code === AUTH_CHECK_RETRYABLE_CODE) ||
    (error as { name?: unknown } | null)?.name === "VibeRetryableError"
  return retryable && attempt <= 2 ? { retry: true, delay: 2000 } : { retry: false }
}

export function createPlugin(dependencies: PluginDependencies = {}): VibePlugin {
  const createClient = dependencies.createClient ?? ((options) => new AcpClient(options))
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const options = readOptions(ctx.options)
      const cwd = ctx.location.directory
      const command = resolveVibeAcpCommand(options.command)
      const debug = options.debug
        ? (message: string, data?: unknown) =>
            console.error(`[opencode-with-vibe] ${message}`, data === undefined ? "" : (JSON.stringify(data)?.slice(0, 300) ?? ""))
        : undefined

      // Hand OpenCode's MCP servers (remote HTTP and local stdio) to vibe-acp in ACP wire format — accepted
      // on session/new and session/resume since vibe-acp 3.2 — so Vibe can call the same servers OpenCode would.
      // Best-effort: a listing failure never blocks startup.
      const mcpServers: AcpMcpServer[] = []
      try {
        await ctx.mcp.transform((editor) => {
          mcpServers.push(...toAcpMcpServers(editor.list() as unknown as (readonly [string, McpServerLike])[]))
        })
      } catch {
        // sessions are created without extra MCP servers
      }

      // The child process is spawned lazily by the first request, never at startup.
      // A user-supplied home is used as-is and never removed; otherwise we mirror the real home into a temp dir we
      // own (falling back to a fresh empty one) and clean it up on dispose.
      const mirrored = options.probeHome === undefined ? mirrorProbeHome() : undefined
      const ownedProbeHome = options.probeHome === undefined ? mirrored ?? mkdtempSync(join(tmpdir(), "opencode-vibe-probe-")) : undefined
      const probeHome = options.probeHome ?? ownedProbeHome!
      // `permission: "ask"` routes Vibe's permission requests through OpenCode's own prompt; probe and
      // throwaway conversations have no OpenCode session, so those fall back to a one-time auto-allow.
      const onPermission =
        options.permission === "ask"
          ? async (request: PermissionRequest): Promise<PermissionOutcome> => {
              const opencodeId = sessions.opencodeSessionFor(request.sessionId)
              if (!opencodeId) return choosePermission(request, "allow")
              try {
                await ctx.permission.assert({
                  sessionID: opencodeId,
                  action: "vibe requests permission for a tool call",
                  resources: request.toolCall?.toolCallId ? [request.toolCall.toolCallId] : [],
                  metadata: { toolCall: request.toolCall ?? null, options: request.options ?? [] },
                } as never)
                return choosePermission(request, "allow")
              } catch {
                return choosePermission(request, "deny")
              }
            }
          : undefined
      const client = createClient({
        command,
        permission: options.permission === "ask" ? "allow" : options.permission,
        onPermission,
        cwd,
        debug,
      })
      const probeClient = createClient({
        command,
        permission: options.permission === "ask" ? "allow" : options.permission,
        cwd,
        env: { ...process.env, VIBE_HOME: probeHome },
        debug,
      })

      // Vibe's model catalogue cache (mirrored with the home) states each model's real window and compaction
      // threshold — the number the Vibe CLI shows context use against. Applying it at startup replaces
      // placeholder sizes (and values learned from an older Vibe routing) before the picker is ever built.
      const limits = readCatalogueLimits(probeHome)
      const hidden = new Set(readHiddenModels(probeHome) ?? [])
      const withLimit = (models: CatalogModel[]): CatalogModel[] =>
        models.map((model) => ({
          ...model,
          ...(limits?.has(model.id) ? { context: limits.get(model.id) } : {}),
          ...(hidden.has(model.id) ? { hidden: true } : {}),
        }))
      const catalog = createCatalog(
        withLimit(disambiguateNames(readCatalog(await ctx.storage.get(CATALOG_KEY)) ?? [...DEFAULT_CATALOG])),
        async (next) => {
          await ctx.storage.set(CATALOG_KEY, serializeCatalog(next))
          await ctx.provider.reload()
        },
        debug,
      )

      const sessions = new VibeSessions(
        client,
        {
          get: (key) => ctx.storage.get(key),
          set: (key, value: SessionRecord) => ctx.storage.set(key, value as unknown as Parameters<typeof ctx.storage.set>[1]),
          remove: (key) => ctx.storage.remove(key),
        },
        {
          cwd,
          mcpServers,
          debug,
          mode: options.mode,
          catalog: catalog.find,
          // Looks up which thinking levels each model offers, once, without sending any prompt. Duplicate display
          // names (the free and paid GLM 5.3 Flash are both "GLM 5.3 Flash (Mistral Hosted)") get distinct names so
          // the picker shows which entry is which.
          onChatSession: discoverOnce(
            async () => {
              const models = await probeCatalog(probeClient, cwd, debug)
              return models ? withLimit(disambiguateNames(models)) : models
            },
            catalog.update,
            debug,
          ),
        },
      )

      let disposed = false

      // Forward OpenCode session deletions to Vibe (ACP `session/delete`, vibe-acp 3.2.1+), so the
      // Vibe-side conversation does not linger after the OpenCode session is gone.
      const events = new AbortController()
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.deleted", "session.forked", "session.renamed"],
            signal: events.signal,
          })) {
            if (event.location && event.location.directory !== cwd) continue
            if (event.type === "session.deleted") await sessions.forget(event.data.sessionID).catch(() => {})
            else if (event.type === "session.forked") await sessions.fork(event.data.sessionID, event.data.parentID).catch(() => {})
            else if (event.type === "session.renamed") await sessions.rename(event.data.sessionID, event.data.title).catch(() => {})
          }
        } catch {
          // the event stream ends on dispose
        }
      })()

      const runtime: Runtime = {
        run: (request) => sessions.run(request),
        model: catalog.find,
        // The context window comes from `usage_update.size`; `toModel` reads it back on the next provider reload.
        learn: (modelId, context) => catalog.learn(modelId, context),
        disposed: () => disposed,
        dispose: async () => {
          if (disposed) return
          disposed = true
          events.abort()
          sessions.dispose()
          await Promise.allSettled([client.dispose(), probeClient.dispose()])
          if (ownedProbeHome) rmSync(ownedProbeHome, { recursive: true, force: true })
        },
      }
      // From here on this generation owns the project's runtime; the previous one (if any) is retired.
      const key = runtimeKey(PLUGIN_ID, cwd)
      const release = install(key, runtime)

      const registrations = await Promise.all([
        ctx.provider.transform((editor) => {
          editor.add({
            info: {
              id: PROVIDER_ID,
              name: PROVIDER_NAME,
              activation: "auto",
              package: PROVIDER_PACKAGE,
            } as Parameters<typeof editor.add>[0]["info"],
            models: catalog.current().map(toModel),
          })
        }),
        ctx.aisdk.hook(
          "sdk",
          (event) => {
            // OpenCode keeps this SDK (and the models it makes) for as long as the project is open, across plugin
            // reloads, so nothing here may capture this generation's client or sessions: look them up per call.
            event.sdk = {
              languageModel: (modelID: string) =>
                new VibeLanguageModel(modelID, {
                  run: (request) => resolve(key).run(request),
                  model: (id) => peek(key)?.model(id),
                  learn: (id, context) => peek(key)?.learn(id, context),
                }),
            }
          },
          { providerID: PROVIDER_ID },
        ),
        ctx.session.hook(
          "model.request",
          (event) => {
            // The kind is the only thing OpenCode does not already send. It sets `x-opencode-session-id` itself
            // (session/model-request.ts); repeating it here is a harmless fallback should that ever change.
            event.headers[KIND_HEADER] = event.kind
            event.headers[SESSION_HEADER] = event.sessionID
          },
          { providerID: MODEL_PROVIDER },
        ),
        // Replaying a failed step would repeat Vibe's side effects (file writes, commands) and permanent auth
        // errors — but a pre-delivery retryable failure (resume unverified, sign-in not checkable right now)
        // sent nothing to the model, so a bounded retry is safe.
        ctx.session.hook(
          "retry",
          (event) => {
            event.decision = retryDecision(event.error, event.attempt)
          },
          { providerID: PROVIDER_ID },
        ),
        // `titleModel`: route title generation to a cheaper Vibe model instead of the active chat model.
        ...(options.titleModel
          ? [
              ctx.session.hook(
                "experimental.model.resolve",
                (event) => {
                  if (event.kind === "title") event.model = { providerID: PROVIDER_ID, id: options.titleModel! } as typeof event.model
                },
                { providerID: PROVIDER_ID },
              ),
            ]
          : []),
        // Slash commands: `/vibe-logout` (ACP `logout`, vibe-acp 3.2.1+), `/vibe-status`, `/vibe-mode`.
        ctx.command?.transform((editor) => {
          editor.add({
            name: "vibe-logout",
            description: "Sign Mistral Vibe out (clears its stored credentials)",
            execute: async () => {
              await client.logout()
            },
          })
          editor.add({
            name: "vibe-status",
            description: "Show Mistral Vibe sign-in status via ACP `_auth/status`",
            execute: async (input) => {
              const status = await client.request("_auth/status", {}).catch((error: unknown) => ({ error: String(error) }))
              await ctx.session.synthetic({
                sessionID: input.sessionID,
                text: `vibe status: ${JSON.stringify(status)}`,
                resume: false,
              } as never)
            },
          })
          editor.add({
            name: "vibe-mode",
            description: "Show or set the Vibe session mode (ask | accept-edits | smart-approve | auto-approve)",
            execute: async (input) => {
              const text = typeof input.prompt === "string" ? input.prompt : JSON.stringify(input.prompt)
              const match = /(ask|accept-edits|smart-approve|auto-approve)/.exec(text)
              let reply: string
              if (match) {
                const mode = match[1]!
                const applied = await sessions.setMode(input.sessionID, mode).catch(() => undefined)
                reply = applied ? `vibe mode set to ${applied}` : "no vibe conversation for this session yet"
              } else {
                reply = "usage: /vibe-mode <ask|accept-edits|smart-approve|auto-approve>"
              }
              await ctx.session.synthetic({ sessionID: input.sessionID, text: reply, resume: false } as never)
            },
          })
        }) ?? Promise.resolve({ dispose: async () => {} }),
      ]).catch(async (error) => {
        // A failed setup must not leave a live runtime (and its vibe-acp process) behind.
        await release()
        throw error
      })

      return async () => {
        await Promise.all(registrations.map((registration) => registration.dispose().catch(() => {})))
        await release()
      }
    },
  }
}

export default createPlugin()
