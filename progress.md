# Progress

## Windows EXE build 0.8.11 (2026-11-23)
- NSIS build exited successfully. Verified EXE metadata and SHA-256, checked that the Fellow UI and cleanup files match source, and ran the simulated Gemini worker regression using the bundled Node and sidecar.
- Installer execution was outside this task. npm reported two moderate advisories during dependency installation.

## Fellow navigation and completed-ticket cleanup (2026-11-23)
- Browser fixtures passed empty state, prompt prefilling, three-layer navigation, separate direct and stage breadcrumbs, live card focus, all filters and Escape without stopping generation.
- Cleanup fixture passed a concurrent update and delayed cleanup response. Authenticated HTTP and WebSocket cleanup and durable deletion/failure scenarios are covered by sidecar tests.
- Sidecar tests 505/505 and TypeScript and Git whitespace checks passed. Verified source and fixtures; installed EXE was outside scope.

## Fellow board with multiple tasks (2026-11-23)
- Reproduced focus loss when one worker updated while another worker's action was focused.
- Verified the repaired board with 29 simulated tasks in a narrow desktop iframe. The board retained scroll and focus during background progress and preserved the selected button when other workers changed groups. Successfully opened three distinct tasks, including an archive entry beyond the former twelve-item limit.
- Passed 31 focused frontend and completion tests and Git whitespace checks. Verified the source with mock data; no installer build or live account actions.

## Windows EXE build 0.8.10 (2026-11-23)
- Desktop preparation, native release compilation and NSIS packaging finished with exit 0. Installer and app version metadata read 0.8.10.
- Verified relevant source and bundle files by SHA-256, checked NSIS resource entries and the installer header, and calculated the installer SHA-256. Installation was outside verification.

## Desktop code audit (2026-11-23)
- Inspected desktop-lite and sidecar changes against origin/desktop-lite.
- Initial sandboxed integration tests were denied access to localhost. Re-ran with approved loopback access and 501 tests passed before the final fixes and regressions.
- Fixed job request ownership, workbench refresh/thumbnail staleness, worker lock and artifact accounting, specialist defaults, provider-specific stop handling, and peer context token lookup.
- Initial native Cargo check, TypeScript check, JS syntax checks and diff whitespace checks passed.
- Final sidecar suite passed 504 tests, including simulated Gemini cancellation, peer-specific WeChat notifications, and workbench job ordering. Native suite passed 36 default tests and one opt-in fake video runner test. Direct artifact-routing probe passed.
- Installed desktop, live provider credentials, and the opt-in live sync test were outside verification.

- Inspected working tree, package scripts, title references, and relevant project memory.
- Started tracing rename, automatic title updates, and history persistence.
- Changed claude-chat/server.js and claude-chat/public/index.html while retaining their pre-existing edits.
- Added claude-chat/conversation-title.test.js: stale save/refresh races, existing legacy titles, isolated real-server PATCH validation, unchanged metadata, process restart and deletion protection.
- Focused regression checks: 31/31 passed.
- Full claude-chat suite: 450/450 passed; log in .codex/rename-test-suite.log.
- npm.cmd run typecheck, server parse, inline script parse and git diff --check passed.
- Inspected real browser UI in isolated scratch service. Failure retains input/retry; IME Enter does not submit; Escape cancels; background refresh keeps editor; successful title survives browser reload.
- Installed desktop application was not rebuilt or installed. No live AI provider requests were needed.
# DeepSeek 422 repair (2026-11-17)
- Final: full claude-chat test suite passed (dot reporter, exit 0); root TypeScript check, server syntax and diff whitespace checks passed.
- Rebuilt desktop sidecar with npm.cmd run desktop:prepare; source/bundle server.js and agent-provider-compat.js byte matches verified.
- Repeated the 3 compatibility tests using bundled node.exe and bundled SDK: passed, including old tool-search session resume. Bundled HTTP 200 and WebSocket system event passed.
- Preparation reported one moderate dependency advisory; no dependency/lockfile changes made for this unrelated notice.
- No real DeepSeek API request, installer build, or installation performed. Existing prior changes retained.
- Implemented scoped agent-provider-compat.js and applied it to common buildAgentEnv (main chat, dispatch, scheduler and WeChat agent callers).
- Focused real-SDK integration tests passed (3); server environment/dispatch integration probe passed. Includes inherited flag override and preservation of official-provider settings.
- Temporary baseline probes intentionally failed old expectations while inspecting default runtime wire behavior; all probe files removed. Exact inline declaration path remains dependent on runtime feature activation.
- Read provider environment construction, SDK metadata and existing integration fixtures; reviewed official docs.
- Existing workspace changes preserved. New investigation appended to existing planning files.

# Subtask follow-up repair (2026-11-17)
- Desktop bundle prepared. server.js, public/index.html and agent-provider-compat.js match source byte-for-byte. Bundled Node ran all 19 subtask/DeepSeek compatibility tests successfully; bundled HTTP 200 and authenticated WebSocket startup passed.
- Dependencies unchanged by this task; npm ci reported 2 moderate advisories. No dependency remediation included in this scoped repair.
- No real Gemini task or installation performed. Test browser returned to about:blank; isolated server and exact temporary data directory cleaned up.
- Browser QA passed: completed history shows all 8 saved steps; a live follow-up displays all 7 steps instead of 3; terminal snapshot fills 9 steps; Hydrogen is the transmitted default. Explicit Argon selection persists server-side and restores after reload with all 8 history steps.
- Browser checked desktop and narrow layout; no horizontal overflow. Final authenticated desktop-embed page has an open WebSocket and no console warnings/errors. Initial fixture omitted desktop auth/origin parameters, causing expected authentication/origin errors; corrected fixture parameters and reloaded. A collapsed squad must be expanded before its row can be clicked.
- Full suite: 457/457 passed; root TypeScript check and git diff whitespace checks passed.
- Implemented Hydrogen default in composer, send path and backend fallback; explicit saved choices take precedence.
- Restored saved follow-up steps, added complete expandable process for all reply states, and reconcile full step snapshots on reconnect/completion with indexed incremental events.
- Fixed Gemini DONE-only and Codex completed-only tool events being dropped, without duplicating tools that also report a start.
- All 16 focused subtask tests pass, including >200 steps, uncertain delivery, queue serialization, history restoration and native-session recovery.
- Test harness adjustments: include new model helper in VM fixture; multi-line destructured function signature cannot use the generic function extractor, so reused existing dispatch slice extraction; passed explicit profileData to avoid evaluating a missing fixture default.
- Isolated browser verification server started with temporary data and a non-executing Gemini profile; no production conversation data used.

# Windows EXE build (2026-11-17)
- Complete: desktop:build exited 0, producing inkfellow_0.8.6_x64-setup.exe (266069873 bytes / 253.74 MiB) at 2026-11-17 20:28:53 +08:00.
- Installer FileVersion and ProductVersion are 0.8.6; MZ header checked; final bundle-source matches rechecked for server.js, public/index.html and agent-provider-compat.js.
- SHA256: 584FB15D78FC88158492F891BF077D97D8B0E78C117C6C64FA4F519E58B786E5. Version-file whitespace checks passed.
- Final artifact includes current workspace changes; prior 0.8.5 installer preserved. No installation or app restart performed.
- Cargo release compilation succeeded; app.exe version reads 0.8.6. NSIS compression is active.
- Source/bundle checks and NSIS resource list confirm current server.js, public/index.html and agent-provider-compat.js are included. Manifest uses src-tauri/../ paths, so verification normalizes paths rather than comparing raw absolute strings.
- Tauri config, Cargo manifest and app lockfile entry updated to 0.8.6. Build started with output logged to the system Temp directory.
- desktop:prepare completed, and Cargo is compiling app v0.8.6. Installed app remains running from its separate installation path; packaging does not require closing it.
- Build emits existing macOS identifier warning and 2 moderate dependency advisory notices; neither has blocked Windows compilation. No dependency changes made.
- Inspected existing installers, version manifests and sidecar preparation. Building current workspace with prior changes preserved; installation is out of requested scope.


## Fellow migration to main (2026-11-24)
- Inspected branch state and preserved the current desktop worktree.

- Local migration commit 554ee31 on codex/port-fellow-main. Existing desktop worktree changes were preserved.

- Published hash-verified commits, merged PR #5 into main, and checked the actual GitHub branch ref.

## P0/P1 follow-up
- GitHub main still at 6f691ed. Starting with identical verified worktree tree and existing dependencies.

- P0/P1 functionality committed locally as 6919c78. End-to-end fake native CLI and WeChat tests passed, including write scope, reuse, notification routing, and artifact range reads.

- Verified all P0/P1 changes are in remote main via PR #6.
