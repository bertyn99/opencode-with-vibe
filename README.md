# opencode-with-vibe

An [OpenCode](https://opencode.ai) plugin that adds **Mistral Vibe** as a model provider (`vibe/...`) by the official
**`vibe-acp`** binary over the [Agent Client Protocol](https://agentclientprotocol.com). OpenCode **v2** only.

## ToS

This plugin only runs the official `vibe-acp` binary that you installed and logged into yourself. It **doesn't**
emulate or call any Mistral HTTP APIs.

Other plugins emulate API calls, so they will eventually get banned. This plugin avoids that risk.

## Install

1. Install the Mistral Vibe CLI and sign in once (`vibe`). `vibe-acp` is resolved from the `command` option, then the `VIBE_ACP_BIN` env var, then `~/.local/bin/vibe-acp` (the `uv tool` location) when it exists, then `PATH`
2. Add the plugin to `opencode.json`

```json
{
  // ...
  "plugins": ["opencode-with-vibe"]
  // ...
}
```

### Options

| Option       | Type                 | Default | Meaning                                                                                                             |
| ------------ | -------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `permission` | `"allow"` / `"deny"` / `"ask"` | `allow` | How to answer Vibe's permission requests. **`allow` answers each with a one-time approval** (`allow_once`) and never writes standing approval into your Vibe config; `deny` rejects; `ask` routes each request through OpenCode's own permission prompt |
| `command`    | `string`             | auto    | `vibe-acp` executable to spawn. Default resolution: `VIBE_ACP_BIN` env var, then `~/.local/bin/vibe-acp` if present, then `vibe-acp` on `PATH` |
| `mode`       | `string`             | unset   | Default Vibe session mode applied on new and resumed conversations (`ask`, `accept-edits`, `smart-approve`, `auto-approve`) |
| `titleModel` | `string`             | unset   | Route title generation to this Vibe model id instead of the active chat model |
| `debug`      | `boolean`            | `false` | Log ACP traffic, extension notifications and internal decisions to stderr (`[opencode-with-vibe] …`) |

`vibe-acp` takes no arguments; it is started in the project directory and inherits your existing Vibe sign-in. The
plugin never calls `authenticate`, because the CLI is already logged in.

MCP servers configured in OpenCode (`"mcp"` in `opencode.json`) are passed to `vibe-acp` in ACP wire format on
`session/new` and `session/resume` (supported since vibe-acp 3.2): remote servers as `{ type: "http", url, headers }`,
local stdio servers as `{ name, command, args, env }`. Disabled and OAuth servers are skipped.

Non-image file attachments are forwarded as ACP `resource` blocks (inlined text/base64) or `resource_link` (remote
URLs), which vibe-acp 3.2.2 accepts via `prompt_capabilities.embedded_context`. Images still go as image blocks.

Slash commands: `/vibe-logout` (ACP `logout`), `/vibe-status` (`_auth/status`), `/vibe-mode <mode>`
(`session/set_config_option`). OpenCode session deletions, forks and renames are forwarded to Vibe
(`session/delete`, `session/fork`, `_session/set_title`).

### Models and thinking levels

The plugin reads the available models and their thinking levels directly from `vibe-acp` at runtime. vibe-acp 3.2.2
advertises `_meta.thinking_levels` on every model option, so no scratch-session switching is needed; older builds
fall back to switching a scratch session through each model. Until the probe finishes, a hard-coded list of the
models `vibe-acp` 3.1.3 shipped with is used. Live `config_option_update` notifications keep the active model, level
and mode in sync.

Every model becomes one OpenCode model, and each `thinking` level becomes a variant (`vibe/mistral-large-4-0#high`).
The context window shown by OpenCode comes from the `usage_update.size` that Vibe sends once a model has been used.

### Session modes

Vibe has its own session modes (`ask`, `accept-edits`, `smart-approve`, `auto-approve`). The plugin leaves the mode you
chose alone, but repairs it after a model switch, because Vibe resets it (switching to `mistral-medium-latest` drops it
back to `ask`).

## Known limitations

- **Vibe** uses its own system prompt and tools; OpenCode's tools and agents are not offered to it
- titles use the chat model through Vibe unless `titleModel` is set, so each one costs tokens
- a resumed conversation on vibe-acp older than 3.2.2 is re-configured on its first message, because those builds forget the model and thinking level on resume
