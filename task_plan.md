# Conversation rename repair

## Windows EXE build 0.8.11 (2026-11-23)
- Package the reviewed Fellow navigation and cleanup changes as a new Windows x64 installer.
- Bumped the Tauri and Cargo version records to 0.8.11 to keep the previous installer distinct.
- Standard desktop build passed. The installer PE header, version metadata, packaged resource manifest, and source-to-bundle hashes were verified (complete).
- Installer: src-tauri/target/release/bundle/nsis/inkfellow_0.8.11_x64-setup.exe (266098499 bytes, 2026-11-23 19:33:58 +08:00).
- SHA-256: 994D0657F348172BF93A8E3BD2518E49C65DD35628F7CAB17C1C0026ACFC34EE

## Fellow navigation and completed-ticket cleanup (2026-11-23)
- Reviewed all three navigation levels, live ticket rendering, cleanup persistence, and frontend synchronization (complete).
- Repaired Escape handling, task navigation and focus, status presentation, per-ID cleanup, and deletion failures. Browser fixture and 505 sidecar tests passed.
- PowerShell rejected brace expansion in the initial search. Re-ran with explicit paths.

## Fellow board with multiple tasks (2026-11-23)
- Reproduced an unrelated task update removing the currently focused button in the open board.
- Preserved task rows and controls across refreshes. Browser verification passed with 29 mock tickets, including 14 initially active, more than 12 archived, and three distinct task chat targets (complete).

## Windows EXE build 0.8.10 (2026-11-23)
- Package the reviewed worktree as a new NSIS installer. Bumped all three version records to 0.8.10 to distinguish the new build from the existing 0.8.9 installer.
- Standard desktop build succeeded. Verified the installer signature, version, SHA-256, and NSIS sidecar inputs (complete).
- Installer: src-tauri/target/release/bundle/nsis/inkfellow_0.8.10_x64-setup.exe (266109454 bytes, 2026-11-23 15:53:46 +08:00).
- SHA-256: 450421614F4E7DC878A3195DF2B61EFA4B7BA88FB7F9328EC431192DBAF7D3C0

## Desktop code audit (2026-11-23)
- Reviewed local commits and worktree changes relative to origin/desktop-lite, preserving existing work (complete).
- Fixed confirmed worker lifecycle, artifact routing, WeChat context, and workbench races. Added targeted regressions (complete).
- Sidecar: 504 passed. Native: 36 default tests plus the opt-in fake video runner passed. Type, syntax, and whitespace checks passed (complete).
- Validation issues: default sandbox blocked localhost and temporary Git clone; both passed in approved execution. Updated the Gemini fixture to observe the actual server_tool_use event.

## Windows EXE build 0.8.6 (2026-11-17)
- Goal: produce a fresh Windows installer containing the current verified DeepSeek and subtask fixes.
- Phase 1: inspect packaging configuration and bump desktop version from existing 0.8.5 to 0.8.6 (complete).
- Phase 2: run desktop:build and wait for completed NSIS output (complete; exit 0).
- Phase 3: verify artifact version, freshness, hash and packaged resources (complete).
- Artifact: src-tauri/target/release/bundle/nsis/inkfellow_0.8.6_x64-setup.exe; 266069873 bytes; FileVersion/ProductVersion 0.8.6; modified 2026-11-17 20:28:53 +08:00.
- SHA256: 584FB15D78FC88158492F891BF077D97D8B0E78C117C6C64FA4F519E58B786E5.
- Packaging verified through fresh completed NSIS build, normalized resource entries and final source/bundle hashes. Installer was not executed or installed.
- Preserve current workspace changes. Packaging requested; installation not requested.
- Existing verification: preceding task passed 457 source tests, 19 bundled tests, typecheck and bundled startup. Repeat only packaging-relevant checks.

## Subtask follow-up and detail repair (2026-11-17)
- Goal: audit follow-up reliability, default Gemini follow-ups to gemini-4-hydrogen, and show complete recorded steps in subtask details.
- Phase 1: inspect model selection, event collection, snapshots and history restoration (complete).
- Phase 2: implement scoped fixes with meaningful regression coverage (complete).
- Phase 3: frontend interaction, server/full regression checks and desktop bundle verification (complete).
- Delivery: 457 full-suite tests passed; 19 bundled compatibility/subtask tests passed. Bundled server, frontend and provider-compat source files match; bundled HTTP 200 and authenticated WebSocket system event passed.
- Browser verified complete live/completed steps, persisted restoration, Hydrogen default transmission, and explicit model choice persistence. No real account task, installer build or installed-client update performed.
- Preserve existing changes, including DeepSeek compatibility repair. Do not install without an installation request.
- Initial finding: restored follow-up assistant items explicitly set steps to [], discarding saved tool blocks from detail views.

## DeepSeek 422 compatibility repair (2026-11-17)
- Goal: prevent Claude tool-search wire types unsupported by DeepSeek from breaking desktop API conversations.
- Preserve all existing uncommitted changes and prior planning notes.
- Phase 1: inspect provider routing, SDK version and official compatibility documentation (complete).
- Phase 2: inspect actual SDK gateway wire payloads, implement scoped compatibility policy (complete; exact inline rejection not reproduced in isolation).
- Phase 3: regression tests, full sidecar suite, desktop bundle verification (complete).
- Verification: full node test suite, focused actual-SDK gateway tests, typecheck and diff checks passed. Desktop bundle files match source; actual bundled Node/SDK passed gateway round-trip/resume tests; bundled HTTP 200 and WebSocket system event verified.
- No real DeepSeek account request, installer build or installed-client update performed.
- Release boundary: source/bundle verification does not mean installed app updated; no installation requested.
- Findings: runtime 2.1.321; gateway tool search became default in 2.1.304; current buildAgentEnv does not disable it for third-party APIs.
- Lookup note: platform.deepseek.com/guide/anthropic was inaccessible; used official api-docs.deepseek.com instead.

Goal: Make desktop AI conversation renaming easy to use and durable across replies, switching, reconnects, and restart.

## Phases
1. Inspect title persistence and existing UI (complete).
2. Repair title ownership/persistence and improve rename interaction (complete).
3. Add focused race/persistence regression checks and verify affected code (complete).

## Constraints
- Preserve pre-existing uncommitted changes.
- Scope changes to AI conversation titles and history UI.
- Report source verification separately from installed desktop behavior.

## Errors
- PowerShell quoting failed once on a search; switched to single quoted patterns and Node reads for UTF-8 source output.
- Node REPL does not expose process; test helper now inherits its environment and uses a child bootstrap. An assignment failure left a helper listening; identified its exact port/PID for cleanup.
- Screenshot output path was rejected by browser tool workspace rules; inspected the returned screenshot directly instead.

## Fellow migration to main (2026-11-24)
- Audit current main and desktop feature boundaries (in progress).
- Port the Fellow manager and concurrent worker flow from a main-based isolated checkout.
- Run main and focused regressions, then report additional migration candidates.
- Git remote lookup failed through configured loopback proxy. Check refs through the GitHub connector and continue locally.

- Audited remote main eeb33a0. GitHub connector supplied 43 changed paths, verified against Git blob hashes in a local baseline. Implementing a Web adapter for the desktop ticket engine and main's SDK/event log.

- Implemented Web Fellow navigation, persistent Worker tickets, independent scoped execution, and Web event-log integration (complete).
- Focused API and browser tests pass. Windows suite 186/188. Reproduced the same two Antigravity failures on unchanged remote main. Preparing the main merge.
- Git fetch through the configured proxy and direct connection both failed. Using GitHub connector to publish hash-verified blobs and tree.

- Fixed two pre-existing share-page lint issues in a separate commit. Typecheck, lint, and all four share-registry tests pass.
- Added and verified ticket storage isolation between chat ports. Windows reports 187/189, including three Fellow tests; the same two Antigravity failures reproduce on baseline.
- GitHub CI #43 passed. PR #5 merged. Verified remote main at 6f691edefd944eab3ad1b075a67340b0748c4e13 and no tree differences from the tested PR head (complete).

## All Fellow P0 and P1 work (2026-11-24)
- Confirm exact main baseline and inventory reusable desktop runtimes (in progress).
- Add persistent Codex and Antigravity execution with safe scoped tool support for Fellow plus unified WeChat tickets/reports.
- Parallel normal chat runtimes and tabs, per-chat settings, model handoff.
- Completion notices and access-controlled artifact links.
- Test and merge all requested work.

- Connected Gemini and Codex Fellow tools through a local MCP bridge, scoped writes, and per-peer WeChat reports.
- Added independent ordinary conversations and persistent provider runners, tabs, notification recovery, and authenticated previews/downloads.
- Matching Windows portables now make prior Antigravity fixture tests green. Full result 244/244 and Web type/lint checks pass. Publishing verified worktree commits for CI.

- Read-only probes with real Codex and Gemini CLI called the scoped MCP bridge and returned the receipt. Final Windows regression 244/244. CI #45 passed. PR #6 merged and remote main 092eb4e5c02859ef8f40f02457e203dffabdf0fe matches the CI-tested tree (complete).
