import { Form } from "@opencode/schema/form"
import type { ElicitationCreateRequest, ElicitationProperty, ElicitationResponse } from "../acp/types"

export interface ElicitationHost {
  form: {
    create(input: {
      sessionID: string
      id?: Form.ID
      title: string
      fields: readonly [Form.Field, ...Form.Field[]]
    }): Promise<unknown>
    cancel(input: { sessionID: string; formID: Form.ID; message?: string }): Promise<unknown>
  }
}

interface PendingForm {
  sessionID: string
  formID: Form.ID
  schema: Record<string, ElicitationProperty>
  required: Set<string>
  resolve: (response: ElicitationResponse) => void
  settled: boolean
}

/**
 * Translates `vibe-acp` `elicitation/create` requests (`ask_user_question`) into OpenCode native
 * `ctx.session.form` prompts and resolves them when `form.replied` / `form.cancelled` events arrive.
 */
export class ElicitationBridge {
  private pending = new Map<string, PendingForm>()

  constructor(
    private readonly host: ElicitationHost,
    private readonly opencodeSessionFor: (acpSessionId: string) => string | undefined,
    private readonly debug?: (message: string, data?: unknown) => void,
  ) {}

  async handle(request: ElicitationCreateRequest, signal: AbortSignal): Promise<ElicitationResponse> {
    if (signal.aborted) return { action: "cancel" }
    const sessionID = this.opencodeSessionFor(request.sessionId)
    if (!sessionID) {
      this.debug?.("elicitation ignored: unknown session", { acpSessionId: request.sessionId })
      return { action: "cancel" }
    }

    const properties = request.requestedSchema?.properties ?? {}
    const required = new Set(request.requestedSchema?.required ?? [])
    const fields = buildFormFields(properties, required)
    if (fields.length === 0) return { action: "cancel" }
    const nonEmptyFields = fields as [Form.Field, ...Form.Field[]]

    const formID = Form.ID.create()
    const title = request.requestedSchema?.description?.trim() || request.message || "Vibe question"

    return await new Promise<ElicitationResponse>((resolve) => {
      const entry: PendingForm = {
        sessionID,
        formID,
        schema: properties,
        required,
        settled: false,
        resolve: (response) => {
          if (entry.settled) return
          entry.settled = true
          signal.removeEventListener("abort", onAbort)
          this.pending.delete(formID)
          resolve(response)
        },
      }

      const onAbort = () => {
        void this.host.form.cancel({ sessionID, formID, message: "Cancelled by Vibe" }).catch(() => {})
        entry.resolve({ action: "cancel" })
      }

      // Register BEFORE awaiting form.create so fast replies cannot race ahead of registration.
      this.pending.set(formID, entry)
      signal.addEventListener("abort", onAbort, { once: true })

      void this.host.form
        .create({ sessionID, id: formID, title, fields: nonEmptyFields })
        .catch((error) => {
          this.debug?.("form.create failed", String(error))
          entry.resolve({ action: "cancel" })
        })
    })
  }

  onFormReplied(data: { id?: string; answer?: Record<string, unknown> }) {
    if (!data.id) return
    const entry = this.pending.get(data.id)
    if (!entry) return
    const content = validateAnswer(data.answer ?? {}, entry.schema, entry.required)
    entry.resolve(content ? { action: "accept", content } : { action: "cancel" })
  }

  onFormCancelled(data: { id?: string }) {
    if (!data.id) return
    const entry = this.pending.get(data.id)
    if (!entry) return
    entry.resolve({ action: "cancel" })
  }

  dispose() {
    for (const entry of [...this.pending.values()]) {
      void this.host.form.cancel({ sessionID: entry.sessionID, formID: entry.formID, message: "Plugin disposed" }).catch(() => {})
      entry.resolve({ action: "cancel" })
    }
  }
}

function buildFormFields(properties: Record<string, ElicitationProperty>, required: Set<string>): Form.Field[] {
  const fields: Form.Field[] = []
  for (const [key, prop] of Object.entries(properties)) {
    const isRequired = required.has(key)
    if (prop.type === "string") {
      fields.push({
        key,
        type: "string",
        title: prop.title ?? key,
        description: prop.description,
        required: isRequired,
        options: prop.oneOf?.map((opt) => ({ value: opt.const, label: opt.title ?? opt.const })),
        // Vibe omits JSON Schema enum validation specifically to allow free-text "Other" answers.
        custom: true,
      })
    } else if (prop.type === "array") {
      fields.push({
        key,
        type: "multiselect",
        title: prop.title ?? key,
        description: prop.description,
        required: isRequired,
        options: (prop.items?.anyOf ?? []).map((opt) => ({ value: opt.const, label: opt.title ?? opt.const })),
        minItems: isRequired ? 1 : undefined,
        custom: true,
      })
    }
  }
  return fields
}

function validateAnswer(
  answer: Record<string, unknown>,
  schema: Record<string, ElicitationProperty>,
  required: Set<string>,
): Record<string, string | string[]> | undefined {
  const content: Record<string, string | string[]> = {}
  for (const [key, prop] of Object.entries(schema)) {
    const raw = answer[key]
    if (prop.type === "string") {
      const value = typeof raw === "string" ? raw.trim() : ""
      if (!value) {
        if (required.has(key)) return undefined
        continue
      }
      content[key] = value
    } else if (prop.type === "array") {
      const list = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : typeof raw === "string" && raw.trim() !== ""
          ? [raw.trim()]
          : []
      if (list.length === 0) {
        if (required.has(key)) return undefined
        continue
      }
      content[key] = list
    }
  }
  return content
}
