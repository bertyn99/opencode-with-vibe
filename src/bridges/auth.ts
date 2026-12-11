import type { Plugin } from "@opencode/plugin"
import type { AcpClient } from "../acp/client"
import { PROVIDER_ID, PROVIDER_NAME } from "../models"

type Ctx = Parameters<Plugin.Plugin["setup"]>[0]

export interface AuthIntegrationHandle {
  dispose: () => Promise<void>
  reportAuthRequired: (message?: string) => Promise<void>
  clearStatus: () => Promise<void>
}

interface DelegatedStartMeta {
  attemptId?: string
  signInUrl?: string
  expiresAt?: string
}

const METHOD_BROWSER_ID = "vibe-browser"

export async function registerAuthIntegration(deps: {
  ctx: Ctx
  client: AcpClient
  onAuthenticated?: () => Promise<void>
  debug?: (message: string, data?: unknown) => void
}): Promise<AuthIntegrationHandle> {
  const { ctx, client, onAuthenticated, debug } = deps
  const integration = ctx.integration
  if (!integration?.transform) {
    return {
      dispose: async () => {},
      reportAuthRequired: async () => {},
      clearStatus: async () => {},
    }
  }

  const clearStatus = async () => {
    try {
      const active = await integration.connection?.active?.(PROVIDER_ID).catch(() => undefined)
      if (!active) return
      await integration.connection?.status?.({
        integrationID: PROVIDER_ID,
        connection: active,
        status: undefined,
      })
    } catch (error) {
      debug?.("clear integration status failed", String(error))
    }
  }

  const reportAuthRequired = async (message = "Mistral Vibe sign-in required. Re-authenticate via /connect or `vibe --setup`.") => {
    try {
      const active = await integration.connection?.active?.(PROVIDER_ID).catch(() => undefined)
      if (!active) return
      await integration.connection?.status?.({
        integrationID: PROVIDER_ID,
        connection: active,
        status: { status: "needs_auth", message },
      })
    } catch (error) {
      debug?.("report integration status failed", String(error))
    }
  }

  let registration: { dispose: () => Promise<void> }
  try {
    registration = await integration.transform((editor) => {
      editor.update?.(PROVIDER_ID, (item) => {
        item.name = PROVIDER_NAME
      })
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: METHOD_BROWSER_ID,
          type: "oauth",
          label: "Sign in to Mistral Vibe (Browser)",
        },
        authorize: async () => {
          const started = await client.request<{ _meta?: { "browser-auth-delegated"?: DelegatedStartMeta } }>("authenticate", {
            methodId: "browser-auth-delegated",
            action: "start",
          })
          const meta = started?._meta?.["browser-auth-delegated"]
          if (!meta?.attemptId || !meta?.signInUrl) {
            throw new Error("vibe-acp did not return browser-auth-delegated metadata; upgrade vibe-acp or run `vibe --setup`")
          }
          const attemptId = meta.attemptId
          const expiresAt = meta.expiresAt ? Date.parse(meta.expiresAt) : undefined
          const callback = client
            .request("authenticate", {
              methodId: "browser-auth-delegated",
              action: "complete",
              attemptId,
            })
            .then(async () => {
              await clearStatus()
              await onAuthenticated?.().catch((error) => debug?.("post-auth refresh failed", String(error)))
              return {
                type: "oauth" as const,
                methodID: METHOD_BROWSER_ID as never,
                refresh: "vibe-managed",
                access: "vibe-managed",
                expires: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
              }
            })

          return {
            url: meta.signInUrl,
            instructions: "Complete Mistral Vibe sign-in in your browser.",
            ...(expiresAt && Number.isFinite(expiresAt) ? { expiresAt } : {}),
            mode: "auto" as const,
            callback,
          }
        },
        revoke: async () => {
          await client.logout()
          await clearStatus()
        },
      })

      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: "vibe-setup",
          type: "command",
          label: "Run Mistral Vibe CLI setup",
          command: ["vibe", "--setup"],
        },
      })

      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          type: "env",
          names: ["MISTRAL_API_KEY"],
        },
      })
    })
  } catch (error) {
    debug?.("integration transform failed; continuing without auth integration", String(error))
    return {
      dispose: async () => {},
      reportAuthRequired: async () => {},
      clearStatus: async () => {},
    }
  }

  return {
    dispose: () => registration.dispose(),
    reportAuthRequired,
    clearStatus,
  }
}
