# Findings

## Fellow navigation and completed-ticket cleanup (2026-11-23)
- The stage's Escape handler previously ran after the global stop handler. Worker routing also closed the stage before the destination finished loading.
- Ticket updates refreshed both stage and inline cards with innerHTML. Active cards now preserve action buttons across progress updates.
- Replacing all ticket data with a delayed, capped cleanup response could lose newer tasks or resurrect removed ones. Cleanup now applies explicit IDs and reconnects use authoritative snapshots.
- A failed unlink previously reported success and removed the ticket from memory until restart. Cleanup now reports failures and retains those entries.

## Fellow board with multiple tasks (2026-11-23)
- A progress event from one worker replaced the entire open board, removing a different worker's focused action button.
- More than twelve locally available historical tickets made the board's count disagree with the number of reachable rows.

## Desktop code audit (2026-11-23)
- An empty worker write scope grants broad writes, yet acquired no conflicting lock and discarded write results from artifact tracking.
- The specialist registry and execution picked different directories for tasks with a custom cwd; the worker permission callbacks also disagreed on machine access.
- Source-picker events carried no request ownership, so cancelled or fast jobs could clear a newer folder's loading state or leave a stale job handle.
- Worker stop treated Codex and Gemini like Claude, settling the ticket while those runtimes could still be active. Claude's worker bypass mode was also missing the installed SDK's required flag.
- Missing WeChat context could inherit another peer's token. Artifact clicks for absolute paths were sent to the Vault-only viewer.
- Workbench refreshes and thumbnail caching could reuse older data after concurrent reads or a same-name replacement.

- Existing worktree contains unrelated edits, including server.js and public/index.html; preserve them.
- Conversation history UI and inline rename live in claude-chat/public/index.html.
- History persistence is implemented in claude-chat/history-store.js.
- Previous conversation isolation work requires callbacks to keep their owning conversation ID and ignore deleted/stale work.
- Root cause confirmed: saveCurrentConversation derives title from first user message on every save; server upsert blindly spreads that over manually renamed titles.
- Rename currently submits a whole cached summary without checking response, allowing stale metadata writes and silent failure.
- History background refresh replaces innerHTML during editing; rename lacks IME guards and explicit save/cancel controls.
- Fix strategy: PATCH only title for explicit renames; ordinary PUT initializes title once and preserves existing titles (including legacy custom names). Keep date/messages/model unchanged during rename.
- Implemented explicit Save/Cancel controls, Enter/Escape with IME guards, visible rename buttons, retained input on failure, and editor protection during background refresh.
- Ordinary-save cache merges preserve the latest local title; history refresh uses mutation/request versions to reject outdated responses.
- Browser verified narrow (502px) and wide (1100px) layouts, failed PATCH/retry, IME confirmation, cancel, empty-title validation, background refresh and reload persistence.
# DeepSeek 422 investigation (2026-11-17)
- Added provider-scoped ENABLE_TOOL_SEARCH=false plus CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1. The latter also excludes newer inline tool declarations and related beta fields; disabling only ToolSearch does not cover all late tool announcements.
- Real installed SDK 0.3.321 passes strict local gateway tool execution + persisted resume (3 requests), and resume of a real pre-fix tool-search session (4 requests) without losing ordinary tool context.
- Baseline probe confirmed default SDK requests contain defer_loading and ToolSearch returns tool_reference; exact tool_definition rejection was not reproduced in the isolated default-settings fixture. Runtime code contains inline tool_addition/tool_definition emission, so both relevant feature paths are disabled for compatible gateways.
- Official gateway compatibility switch: https://code.claude.com/docs/en/llm-gateway-protocol#disable-pre-release-capabilities
- Error rejects nested messages content type tool_definition, expects tool_reference; this is schema compatibility, not an authentication/rate-limit error.
- Installed Claude Agent SDK 0.3.321 embeds Claude Code 2.1.321; HEAD package baseline is 0.3.318.
- Official Claude MCP docs: gateway tool search enabled by default since 2.1.304; ENABLE_TOOL_SEARCH=false loads MCP tools upfront. buildAgentEnv currently leaves tool search uncontrolled for DeepSeek and other gateways.
- Official DeepSeek docs confirm Anthropic-compatible endpoint; API date headers are ignored, so changing anthropic-version cannot fix this wire type.
- Sources: https://code.claude.com/docs/en/mcp and https://api-docs.deepseek.com/guides/anthropic_api/

# Subtask follow-up investigation (2026-11-17)
- Gemini follow-ups now use gemini-4-hydrogen unless followupModel was explicitly selected; both composer and outbound message share subtaskCurrentModel, with a backend fallback for absent model values.
- Backend supplies complete accumulated/persisted tool steps on reconnect and terminal events; indexed incremental steps avoid duplicate entries. Removed the follow-up history's silent 200-step truncation.
- Existing queue serialization, unknown-delivery checks, missing-session fallback and credential binding remain covered by focused regression tests.
- Follow-up step display shows only the last 3 steps while running and hides the entire process after completion, despite displaying a step count.
- restoreSubtaskThreads discards persisted dispatchSteps, restoring assistant steps as an empty array.
- Reconnect status events include neither accumulated steps for running work nor persisted steps for completed work, losing events delivered while disconnected.
- pumpSubtaskThread bypasses subtaskCurrentModel and ignores saved followupModel unless restoreSubtaskCards also created a thread; model display and actual send can differ.
- Provider dispatch records Gemini tools only for ACTIVE updates; a DONE-only tool update is dropped. Codex similarly records only item.started, missing completed-only actions.

# Windows EXE build (2026-11-17)
- Current Tauri/Cargo version is 0.8.5; existing 0.8.5 installer predates today's fixes. Use 0.8.6 to distinguish the new artifact.
- desktop:build runs Tauri with desktop:prepare as beforeBuildCommand; bundle includes desktop-lite assets, bundled Node and desktop-bundle/claude-chat resources; target NSIS.


## Fellow migration to main (2026-11-24)
- Local main lags the cached origin/main by 54 commits. Desktop-lite contains uncommitted Fellow and model changes, so use an isolated checkout and inspect the working-tree diff separately.

- Main uses append-only per-conversation history, cursor sync, and separate WeChat fallback. Workers can use independent SDK queries and the same history log, bypassing the single foreground runtime.

- Live CLI probe required Codex's per-server approval setting and Antigravity's workspace .agents MCP config plus per-session permissions. Both actual account CLIs called the read-only tool and returned the receipt after targeted fixes.
