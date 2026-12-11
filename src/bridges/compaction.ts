import { contentText } from "../acp/content"
import type { ToolCallUpdate } from "../acp/types"
import type { VibeSessions } from "../sessions"

export interface CompactionEvent {
  readonly sessionID: string
  result?: { summary: string }
}

/**
 * Intercepts OpenCode's `compaction` hook and runs Vibe's native `/compact` in place on the active
 * ACP conversation, storing `compactedSummary` so the next turn continues without replaying from scratch.
 */
export async function handleNativeCompaction(
  event: CompactionEvent,
  sessions: VibeSessions,
  debug?: (message: string, data?: unknown) => void,
): Promise<void> {
  let res: Awaited<ReturnType<VibeSessions["promptOnSession"]>>
  try {
    res = await sessions.promptOnSession(event.sessionID, "/compact")
  } catch (error) {
    debug?.("native compaction failed, falling back to OpenCode", String(error))
    return
  }
  if (!res) return

  let summary: string | undefined
  for (const update of res.updates) {
    if (update.sessionUpdate !== "tool_call_update") continue
    const call = update as ToolCallUpdate
    if (call.status === "completed" && call.title === "Compacted conversation history" && call.content?.length) {
      const text = call.content.map((item) => contentText(item)).join("").trim()
      if (text) summary = text
    }
  }

  if (!summary) {
    if (/no conversation history to compact/i.test(res.text)) return
    debug?.("native compaction produced no summary, falling back to OpenCode", { text: res.text })
    return
  }

  await sessions.updateRecord(event.sessionID, (record) => ({
    ...record,
    compactedSummary: summary,
    turns: undefined,
  }))
  event.result = { summary }
}
