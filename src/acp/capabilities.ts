import type { ClientCapabilities } from "./types"

export interface CapabilityOptions {
  /** Advertise `elicitation.form` so vibe-acp enables `ask_user_question`. */
  elicitation?: boolean
  /** Advertise `_meta["browser-auth-delegated"]` and `_meta["terminal-auth"]`. */
  auth?: boolean
  /** Opt-in client-delegated filesystem and terminal capabilities. */
  delegateTools?: { fs?: boolean; terminal?: boolean }
}

/**
 * Builds the `clientCapabilities` object sent during ACP `initialize`.
 * Calling with no arguments (e.g. from the model probe) returns `{}` so probe sessions never advertise UI or tool callbacks.
 */
export function buildClientCapabilities(options: CapabilityOptions = {}): ClientCapabilities {
  const capabilities: ClientCapabilities = {}
  if (options.elicitation) {
    capabilities.elicitation = { form: {} }
  }
  if (options.delegateTools?.fs) {
    capabilities.fs = { readTextFile: true, writeTextFile: true }
  }
  if (options.delegateTools?.terminal) {
    capabilities.terminal = true
  }
  if (options.auth) {
    capabilities._meta = {
      "browser-auth-delegated": true,
      "terminal-auth": true,
    }
  }
  return capabilities
}
