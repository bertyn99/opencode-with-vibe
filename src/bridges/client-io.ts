import { spawn, type ChildProcess } from "node:child_process"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  AcpRpcError,
  type FsReadTextFileRequest,
  type FsWriteTextFileRequest,
  type TerminalCreateRequest,
  type TerminalIdRequest,
} from "../acp/types"

const DEFAULT_OUTPUT_BYTE_LIMIT = 256 * 1024

interface ManagedTerminal {
  id: string
  sessionId: string
  child: ChildProcess
  chunks: Buffer[]
  totalBytes: number
  limitBytes: number
  truncated: boolean
  exited: boolean
  exitCode: number | null
  signal: string | null
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>
}

export interface ClientIoOptions {
  fs?: boolean
  terminal?: boolean
  defaultCwd: string
  debug?: (message: string, data?: unknown) => void
}

/**
 * Opt-in handler for ACP client-delegated tools (`fs/read_text_file`, `fs/write_text_file`, `terminal/*`).
 * Disabled by default so `vibe-acp` uses its built-in shell safety policy.
 */
export class ClientIoBridge {
  private terminals = new Map<string, ManagedTerminal>()

  constructor(private readonly options: ClientIoOptions) {}

  async handle(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (method === "fs/read_text_file" && this.options.fs) {
      return this.readTextFile(params as FsReadTextFileRequest)
    }
    if (method === "fs/write_text_file" && this.options.fs) {
      return this.writeTextFile(params as FsWriteTextFileRequest)
    }
    if (this.options.terminal) {
      switch (method) {
        case "terminal/create":
          return this.createTerminal(params as TerminalCreateRequest)
        case "terminal/output":
          return this.terminalOutput(params as TerminalIdRequest)
        case "terminal/wait_for_exit":
          return this.waitForExit(params as TerminalIdRequest, signal)
        case "terminal/kill":
          return this.killTerminal(params as TerminalIdRequest)
        case "terminal/release":
          return this.releaseTerminal(params as TerminalIdRequest)
      }
    }
    throw new AcpRpcError(-32601, `Method not found: ${method}`)
  }

  disposeSession(sessionId: string) {
    for (const [id, term] of this.terminals) {
      if (term.sessionId === sessionId) {
        this.terminate(term)
        this.terminals.delete(id)
      }
    }
  }

  dispose() {
    for (const term of this.terminals.values()) this.terminate(term)
    this.terminals.clear()
  }

  private async readTextFile(req: FsReadTextFileRequest) {
    const raw = await readFile(req.path, "utf8")
    if (req.line === undefined && req.limit === undefined) {
      return { content: raw }
    }
    const lines = raw.split(/\r?\n/)
    const start = Math.max(0, (req.line ?? 1) - 1)
    const end = req.limit !== undefined ? start + Math.max(0, req.limit) : lines.length
    return { content: lines.slice(start, end).join("\n") }
  }

  private async writeTextFile(req: FsWriteTextFileRequest) {
    const dir = dirname(req.path)
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.opencode-vibe-tmp-${crypto.randomUUID()}`)
    try {
      await writeFile(tmp, req.content, "utf8")
      await rename(tmp, req.path)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
    return {}
  }

  private createTerminal(req: TerminalCreateRequest) {
    const terminalId = crypto.randomUUID()
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const entry of req.env ?? []) env[entry.name] = entry.value

    const child = spawn(req.command, req.args ?? [], {
      cwd: req.cwd ?? this.options.defaultCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    })

    const limitBytes = req.outputByteLimit && req.outputByteLimit > 0 ? req.outputByteLimit : DEFAULT_OUTPUT_BYTE_LIMIT
    const term: ManagedTerminal = {
      id: terminalId,
      sessionId: req.sessionId,
      child,
      chunks: [],
      totalBytes: 0,
      limitBytes,
      truncated: false,
      exited: false,
      exitCode: null,
      signal: null,
      exitPromise: Promise.resolve({ exitCode: null, signal: null }),
    }

    const pushChunk = (data: Buffer) => {
      if (data.length === 0) return
      term.chunks.push(data)
      term.totalBytes += data.length
      while (term.totalBytes > term.limitBytes && term.chunks.length > 0) {
        term.truncated = true
        const overflow = term.totalBytes - term.limitBytes
        const head = term.chunks[0]!
        if (head.length <= overflow) {
          term.chunks.shift()
          term.totalBytes -= head.length
        } else {
          term.chunks[0] = head.subarray(overflow)
          term.totalBytes -= overflow
        }
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => pushChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.stderr?.on("data", (chunk: Buffer) => pushChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))

    term.exitPromise = new Promise((resolve) => {
      child.once("error", (error) => {
        this.options.debug?.("delegated terminal error", { terminalId, error: String(error) })
        term.exited = true
        term.exitCode = 1
        resolve({ exitCode: 1, signal: null })
      })
      child.once("exit", (code, sig) => {
        term.exited = true
        term.exitCode = code
        term.signal = sig
        resolve({ exitCode: code, signal: sig })
      })
    })

    this.terminals.set(terminalId, term)
    return { terminalId }
  }

  private getTerminal(req: TerminalIdRequest): ManagedTerminal {
    const term = this.terminals.get(req.terminalId)
    if (!term || term.sessionId !== req.sessionId) {
      throw new AcpRpcError(-32602, `Unknown terminal: ${req.terminalId}`)
    }
    return term
  }

  private terminalOutput(req: TerminalIdRequest) {
    const term = this.getTerminal(req)
    return {
      output: Buffer.concat(term.chunks).toString("utf8"),
      truncated: term.truncated,
      ...(term.exited ? { exitStatus: { exitCode: term.exitCode, signal: term.signal } } : {}),
    }
  }

  private async waitForExit(req: TerminalIdRequest, signal: AbortSignal) {
    const term = this.getTerminal(req)
    if (term.exited) return { exitCode: term.exitCode, signal: term.signal }
    if (signal.aborted) throw new AcpRpcError(-32800, "Terminal wait aborted")
    return await new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
      const onAbort = () => reject(new AcpRpcError(-32800, "Terminal wait aborted"))
      signal.addEventListener("abort", onAbort, { once: true })
      void term.exitPromise.then((res) => {
        signal.removeEventListener("abort", onAbort)
        resolve(res)
      })
    })
  }

  private killTerminal(req: TerminalIdRequest) {
    const term = this.getTerminal(req)
    this.terminate(term)
    return {}
  }

  private releaseTerminal(req: TerminalIdRequest) {
    const term = this.getTerminal(req)
    this.terminate(term)
    this.terminals.delete(req.terminalId)
    return {}
  }

  private terminate(term: ManagedTerminal) {
    if (term.exited) return
    const sendSignal = (sig: NodeJS.Signals) => {
      if (process.platform !== "win32" && term.child.pid) {
        try {
          process.kill(-term.child.pid, sig)
          return
        } catch {}
      }
      term.child.kill(sig)
    }
    try {
      sendSignal("SIGTERM")
      const timer = setTimeout(() => {
        if (!term.exited) {
          try {
            sendSignal("SIGKILL")
          } catch {}
        }
      }, 1500)
      timer.unref?.()
    } catch {}
  }
}
