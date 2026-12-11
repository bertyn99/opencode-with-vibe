import type { AcpClient } from "../acp/client"
import type { VibeSessions } from "../sessions"

/**
 * Synchronizes OpenCode `session.revert.committed` events to Vibe's `_rewind/to` extension RPC.
 * Always passes `restoreFiles: false` because OpenCode restores workspace files via its own snapshot.
 * When `vibeEntryId` was omitted during `session/prompt`, falls back to `session/load` to recover entry IDs.
 */
export class RewindBridge {
  constructor(
    private readonly client: AcpClient,
    private readonly sessions: VibeSessions,
    private readonly debug?: (message: string, data?: unknown) => void,
  ) {}

  async onRevertCommitted(sessionID: string, toMessageID: string): Promise<void> {
    const record = await this.sessions.recordOf(sessionID)
    if (!record?.turns?.length) return
    const turn = record.turns.find((t) => t.opencodeMessageId === toMessageID)
    if (!turn) return

    const acpSessionId = await this.sessions.resolveLive(sessionID).catch(() => undefined)
    if (!acpSessionId) return

    let vibeEntryId = turn.vibeEntryId
    if (!vibeEntryId) {
      const entryIds = await this.sessions.loadEntryIds(sessionID).catch(() => [])
      const userIndex = Math.floor(turn.groupIndex / 2)
      vibeEntryId = entryIds[userIndex]
    }
    if (!vibeEntryId) return

    try {
      await this.client.request("_rewind/to", {
        sessionId: acpSessionId,
        messageId: vibeEntryId,
        restoreFiles: false,
      })
      await this.sessions.updateRecord(sessionID, (current) => ({
        ...current,
        compactedSummary: undefined,
        history: current.history.slice(0, turn.groupIndex),
        turns: current.turns?.filter((t) => t.groupIndex < turn.groupIndex),
      }))
    } catch (error) {
      this.debug?.("native rewind failed, will fall back to replay on next turn", String(error))
    }
  }
}
