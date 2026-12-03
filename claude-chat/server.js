import { createServer } from "node:http";
import { chmodSync, readFileSync, existsSync, writeFileSync, mkdirSync, renameSync, readdirSync, statSync, lstatSync, unlinkSync, createWriteStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { inspect } from "node:util";
import crypto from "node:crypto";

const MIME = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };
import { WebSocketServer } from "ws";
import { query, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { agentProviderCompatibilityEnv } from "./agent-provider-compat.js";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicClientOptions } from "./anthropic-client-options.js";
import { Codex } from "@openai/codex-sdk";
import * as scheduler from "./scheduler.js";
import { PersistentQueryRuntime, SteeringQueue, isTaskLifecycleEvent } from "./agent-session.js";
import { stopRuntime } from "./runtime-stop.js";
import {
  PersistentAgyRuntime,
  AGY_PRINT_TIMEOUT,
  agyRuntimeSignature,
  agyPersistentArgs,
  agyRuntimeReusable,
} from "./agy-runtime.js";
import {
  PersistentCodexRuntime,
  codexRuntimeSignature,
  codexRuntimeReusable,
} from "./codex-runtime.js";
import * as codexProvider from "./providers/codex.js";
import * as agyProvider from "./providers/antigravity.js";
import { spawnWithHiddenConsole } from "./hidden-console.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHistoryStore } from "./history-store.js";
import { ConversationSession } from "./conversation-session.js";
import { SessionRegistry } from "./session-registry.js";
import { DispatchAbortRegistry } from "./dispatch-abort-registry.js";
import { fetchMaybeViaProxy } from "./proxy-fetch.js";
import { renderQrSvgDataUrl } from "./qr-svg.js";
import {
  AGY_INSTALL_URL,
  launchAgyLogin,
  startCodexLogin,
  withPrependedPath,
} from "./member-login.js";
import { currentScheduleTime, schedulerScopeForTurn, SCHEDULER_INTENT_GUIDANCE } from "./scheduler-intent.js";
import { z } from "zod";
import { handleSyncSummary } from "./sync-summary.js";
import {
  PRIMARY_CLAUDE_PROFILE_ID,
  claudeAccountConfigDir,
  hasLocalClaudeCredentials,
  isExtraClaudeAccount,
  launchClaudeLogin,
  mainClaudeConfigDir,
  parseClaudeAuthStatus,
  prepareClaudeAccountDir,
  removeClaudeAccountDir,
} from "./claude-accounts.js";
import {
  compactToolInput,
  historyRoute,
  nativeSessionFamily,
  withConversationContext,
} from "./conversation-context.js";
import { canonicalPath, isSystemProtectedPath, pathWithin } from "./write-scope-lock.js";
import { createTicketStore, TICKET_ID_PATTERN } from "./ticket-store.js";
import { READ_ONLY_TOOLS, WORKER_TOOLS, workerAllowedTools, workerToolDecision, workerToolEvents } from "./worker-watchdog.js";
import {
  STRATEGIST_CONVERSATION_ID,
  STRATEGIST_DISALLOWED_TOOLS,
  STRATEGIST_SYSTEM_PROMPT,
  appendStrategistMemory,
  buildNonClaudeStrategistPrefix,
  buildWorkerSystemPrompt,
  compactStrategistMemoryFile,
  createOrchestrator,
  extractStructuredCompactionSummary,
  extractUsageInputTokens,
  formatTicketReports,
  isInternalStrategistReportPrompt,
  loadSpecialists,
  readStrategistMemory,
  summarizeStrategistMessageForMemory,
} from "./orchestrator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 事件泵绑定的会话上下文。
 *
 * session.claudeRuntimeConversationId 这类字段记的是「此刻」哪个会话在跑，
 * 而 SDK 的子任务事件可能隔几秒才回来——那时它早被下一个会话改写了。
 * 把 context 绑在 runtime 的事件泵上，事件走到哪它跟到哪，不用回头猜。
 * 单会话下两者取值相同；同时跑多个会话时，只有这个是对的。
 * 传播行为见 agent-context.test.js。
 */
const agentContext = new AsyncLocalStorage();

/* 每个对话一份运行时状态。上限指的是「同时在跑」的对话数，不是内存里留着几个
   ——切走的对话仍然活着，回来能接上。
   每个在跑的对话是一个真实的 SDK 子进程加一份 token 消耗，所以这个数不该太大。 */
const MAX_CONCURRENT_CONVERSATIONS = Math.max(
  1,
  Number.parseInt(process.env.MAX_CONCURRENT_CONVERSATIONS || "10", 10) || 10,
);

const sessions = new SessionRegistry({
  limit: MAX_CONCURRENT_CONVERSATIONS,
  resolveCurrentId: () => agentContext.getStore()?.conversationId ?? null,
  createSession: (conversationId) => new ConversationSession({
    conversationId,
    createRuntime: () => new PersistentQueryRuntime({
      contextStore: agentContext,
      queryFactory: query,
      onEvent: handlePersistentClaudeEvent,
      onError: handlePersistentClaudeError,
      onClose: handlePersistentClaudeClose,
      onCallbackError: (error, context) => {
        console.error(`[Web Agent] ${context.source} callback failed without stopping the Claude runtime:`, error);
      },
    }),
    createAgyRuntime: () => new PersistentAgyRuntime({ killProcess: killProcessTree }),
    createCodexRuntime: () => new PersistentCodexRuntime({ killProcess: killProcessTree }),
  }),
  isBusy: (candidate) => sessionIsBusy(candidate),
});

/* `session` 是个路由代理：读写落到「当前上下文属于的那个对话」的实例上。
   当前是谁由 agentContext 决定——它绑在事件泵和客户端消息处理上，跟着异步流
   走，不是发出事件时回头猜的。

   之所以用代理而不是把 291 处 `session.xxx` 改成 `sessions.current().xxx`：
   那 291 处的语义本来就是「当前这个对话的」，代理让这句话继续成立，同时把
   「当前是谁」从一个模块级变量变成随流传递的上下文。 */
const session = new Proxy(Object.create(null), {
  get: (_, prop, receiver) => Reflect.get(sessions.current(), prop, receiver),
  set: (_, prop, value) => Reflect.set(sessions.current(), prop, value),
  has: (_, prop) => Reflect.has(sessions.current(), prop),
  deleteProperty: (_, prop) => Reflect.deleteProperty(sessions.current(), prop),
  ownKeys: () => Reflect.ownKeys(sessions.current()),
  getOwnPropertyDescriptor: (_, prop) => {
    const d = Reflect.getOwnPropertyDescriptor(sessions.current(), prop);
    // 代理的目标对象是空的，报告 configurable:false 会被引擎判为不变量冲突
    return d ? { ...d, configurable: true } : d;
  },
});
const PORT = Number.parseInt(process.env.PORT || "8082", 10);
const HOST = process.env.HOST || "127.0.0.1";
const DESKTOP_MODE = process.env.DESKTOP_MODE === "true";
const DESKTOP_AGENT_TOKEN = process.env.DESKTOP_AGENT_TOKEN || "";
const DEFAULT_CWD = resolve(process.env.VAULT_PATH || process.cwd());
const PERMISSION_MODES = new Set(["plan", "acceptEdits", "auto", "bypassPermissions"]);
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const DEFAULT_PERMISSION_MODE = PERMISSION_MODES.has(process.env.CLAUDE_PERMISSION_MODE)
  ? process.env.CLAUDE_PERMISSION_MODE
  : "auto";

// One-shot background channels such as WeChat still use a dead-stream watchdog.
// The desktop WebSocket runtime below intentionally has no silent-time abort and
// remains alive until the user explicitly stops or resets the conversation.
const STREAM_STALL_MS = 30 * 60_000;
const ASK_USER_QUESTION_TOOL = "AskUserQuestion";
const USAGE_LIMIT_QUERY_TIMEOUT_MS = 12_000;

const htmlPath   = join(__dirname, "public/index.html");
const AUTH_PROFILE_FILE = process.env.CLAUDE_CHAT_AUTH_PROFILE_FILE || join(__dirname, "auth-profile.json");
const WEB_SCHEDULER_PEER = `web:${PORT}`;

const INKFELLOW_SCHEDULER_PROMPT = `【inkfellow 定时任务规则】

${SCHEDULER_INTENT_GUIDANCE}

可用工具：
- create_schedule：创建循环或一次性任务
- get_schedule_time：读取当前时间和毫秒时间戳，供一次性任务换算触发时间
- list_schedules：查看当前用户的任务
- delete_schedule：删除任务
- toggle_schedule：暂停或恢复任务

创建规则：
- 周期任务使用 kind="cron"，并填写 cronExpr。
- 一次性任务使用 kind="once"，并填写 runAtMs，runAtMs 是 Unix 毫秒时间戳。
- timezone 默认使用 Asia/Shanghai。
- taskPrompt 必须是任务触发时发给 Agent 的完整执行指令，不能只写一句模糊描述。
- 通过 scheduler MCP 管理 Inkfellow 定时任务，不使用 Bash、curl 或 /api/cron/jobs 操作定时任务。
- 不要让用户手动配置 sourceChannel/sourcePeer。
- 不要编造任务 ID。

常用 cron：
- 0 9 * * *：每天 9:00
- 0 9 * * 1-5：工作日 9:00
- 0 21 * * *：每天 21:00
- 0 9 * * 1：每周一 9:00
- 0 0 1 * *：每月 1 日 0:00

交互规则：
- 用户说“每个工作日上午 9 点提醒我复盘”时，创建周期任务。
- 用户说“明天提醒我”“每天早上提醒我”时，先问清提醒内容和具体时间。
- 如果用户要取消、暂停或恢复任务，先 list_schedules，再根据用户描述匹配任务并调用对应工具。`;

const WECHAT_OUTPUT_PROMPT = `【微信通道输出规则】

你正在通过微信 bot 和用户对话，用户只能看到你发到微信里的内容。

当用户要求你生成、编辑、制作、发送图片/视频/文档，或要求把产物“发给我/发到微信”时：
- 发送本地图片：单独一行写出 \`![图片](/absolute/path/to/image.png)\`（支持 .png/.jpg/.jpeg/.webp/.gif）。
- 发送本地视频：单独一行写出 \`[视频](/absolute/path/to/video.mp4)\`（支持 .mp4/.mov/.webm；超过 25MB 会自动压缩手机预览版发送）。
- 发送本地文档/文件：单独一行写出 \`[文件](/absolute/path/to/doc.pdf)\`（支持 .pdf/.docx/.xlsx/.pptx/.md/.txt/.csv/.zip/.mp3/.wav/.m4a 等）。
- 路径必须是真实存在的本地绝对路径；系统会自动上传并发送到微信。
- 不要只口头说“已经发了”；没有写出对应 Markdown 引用就不会触发附件发送。

当用户引用之前发过的图片/附件时，优先查看对话历史里的附件本地路径。`;

const WECHAT_FELLOW_PROMPT = `${WECHAT_OUTPUT_PROMPT}

【微信端 Fellow 协同补充】
- 本轮消息来自用户的手机微信，与桌面端 ✦ Fellow 共享同一段对话、长期记忆和后台工单。
- 手机屏幕窄：回复尽量简短清晰、分点编号，避免宽 Markdown 表格和冗长代码块。
- 需要写稿、改文件、剪视频、写代码、操作电脑、小红书/抖音网页发布等具体工作时，直接调用 dispatch_task 异步派发后台任务（必要时指定任意目录 cwd 并开启 allowBash: true），立刻给用户简短确认，不要在前台长时间干等。
- 查询进度用 list_tickets / inspect_ticket，转达用户拍板或补充要求用 message_ticket，中止用 stop_ticket；建定时晨报或提醒直接用 create_schedule / list_schedules。`;

// per-PORT 运行时文件统一放在 data/ 子目录，一条 gitignore 收口，备份运维清晰。
// activeProfileId 完全由前端 localStorage 管理（与 model/effort/permission 同一机制），
// 服务端只接受客户端请求里的 profileId 参数，不再持久化「当前选哪个厂商」。
const DATA_DIR = process.env.CLAUDE_CHAT_DATA_DIR || join(__dirname, "data");
mkdirSync(DATA_DIR, { recursive: true });
// 额外 Claude 会员账号的配置目录（各自的登录凭证在里面），见 claude-accounts.js
const CLAUDE_ACCOUNTS_DIR = process.env.CLAUDE_CHAT_CLAUDE_ACCOUNTS_DIR || join(DATA_DIR, "claude-accounts");

/* ── sidecar 日志 ───────────────────────────────────────────
   桌面端这个进程是被隐藏控制台起的（src-tauri 的 hide_command_window），stdio
   没有重定向，于是 console.log 全部原地蒸发。代码里那些诊断行——
   「[codex] 复用常驻进程 / 起新进程」「[agy] …」、断流重连——因此谁也看不见，
   出了问题只能靠猜。

   所以在桌面模式下往数据目录落一份。这不是审计日志，只为回答「常驻还在生效吗」
   「今天断过几次流」这类问题，所以只留两代、超过 4MB 就滚一次。
   位置：%APPDATA%\com.inkfellow.app\claude-chat\sidecar.log */
if (DESKTOP_MODE) {
  const logPath = join(DATA_DIR, "sidecar.log");
  try {
    if (existsSync(logPath) && statSync(logPath).size > 4 * 1024 * 1024) {
      renameSync(logPath, `${logPath}.1`);
    }
  } catch { /* 滚不动就接着往后写，不值得为此启动失败 */ }
  try {
    /* 新文件先写一个 UTF-8 BOM。日志里有中文（`[codex] 起新进程`），而 Windows
       上 PowerShell 的 Get-Content、老版记事本都按系统 ANSI 码页读无 BOM 的文件，
       中文会变成一串乱码——日志看不懂就等于没写。 */
    const needsBom = !existsSync(logPath) || statSync(logPath).size === 0;
    const stream = createWriteStream(logPath, { flags: "a" });
    stream.on("error", () => { /* 盘满、被占用……都不能把功能带崩 */ });
    if (needsBom) { try { stream.write("﻿"); } catch { /* 同上 */ } }
    for (const level of ["log", "warn", "error"]) {
      const original = console[level].bind(console);
      console[level] = (...args) => {
        original(...args);
        try {
          const text = args.map(a => (typeof a === "string" ? a : inspect(a, { depth: 3 }))).join(" ");
          stream.write(`${new Date().toISOString()} ${text}\n`);
        } catch { /* 同上 */ }
      };
    }
  } catch { /* 开不了流就维持原样 */ }
}

// 启动时自动迁移旧位置的 per-PORT 文件
for (const name of [`session-${PORT}.json`, `history-${PORT}.json`, "history.json",
                     `wechat-bot-${PORT}.json`, `wechat-bot-${PORT}.sync.json`,
                     `wechat-history-${PORT}.json`, `active-profile-${PORT}.json`]) {
  const oldPath = join(__dirname, name);
  const newPath = join(DATA_DIR, name);
  if (existsSync(oldPath) && !existsSync(newPath)) {
    try { renameSync(oldPath, newPath); } catch { }
  }
}

const SESSION_FILE      = join(DATA_DIR, `session-${PORT}.json`);
// The desktop sidecar's port changes each time the app starts.
const WECHAT_STATE_KEY   = DESKTOP_MODE ? "desktop" : PORT;
const WECHAT_CONFIG_FILE = join(DATA_DIR, `wechat-bot-${WECHAT_STATE_KEY}.json`);
const WECHAT_SYNC_FILE   = join(DATA_DIR, `wechat-bot-${WECHAT_STATE_KEY}.sync.json`);
const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
const WECHAT_CDN_BASE_URL = process.env.WECHAT_CDN_BASE_URL || "https://novac2c.cdn.weixin.qq.com/c2c";
const WECHAT_MEDIA_DIR = join(DATA_DIR, `wechat-media-${PORT}`);
const WECHAT_MAX_INLINE_IMAGE_BYTES = Number.parseInt(process.env.WECHAT_MAX_INLINE_IMAGE_BYTES || String(5 * 1024 * 1024), 10);
const WECHAT_MAX_MEDIA_BYTES = Number.parseInt(process.env.WECHAT_MAX_MEDIA_BYTES || String(25 * 1024 * 1024), 10);
mkdirSync(WECHAT_MEDIA_DIR, { recursive: true });

const WECHAT_MESSAGE_ITEM_TYPE = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
};

const WECHAT_UPLOAD_MEDIA_TYPE = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
};

const WECHAT_IMAGE_MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const ALLOW_MACHINE_ACCESS = process.env.INKFELLOW_MACHINE_ACCESS !== "0";
const WECHAT_DEBOUNCE_MS = Math.max(0, Number.parseInt(process.env.WECHAT_DEBOUNCE_MS ?? "3000", 10) || 0);
const WECHAT_MIME_BY_EXT = {
  ...WECHAT_IMAGE_MIME_BY_EXT,
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
};

/* Codex 能选哪些 GPT，真相源是 Codex CLI 自己维护的 ~/.codex/models_cache.json
   （解析和菜单规则在 providers/codex.js）。读一个本地文件就够了，不像 agy 那样
   要起进程，所以这里不需要那套「磁盘缓存 + 后台刷新」：启动读一次，之后按 TTL
   顺手 stat 一下，文件没动过连解析都省掉。

   这一套同样是为了「模型升级不用改代码」：GPT-6 上线那天 CLI 刷新它自己的缓存，
   最迟一分钟后菜单、三档默认值、账号卡片一起变新。 */
const CODEX_MODELS_TTL_MS = 60_000;
let _codexModelsCheckedAt = 0;

/** 目录过期了就重读一次本地缓存；返回是不是真换了一份。永不抛。 */
function refreshCodexModelCatalog({ force = false } = {}) {
  if (!force && Date.now() - _codexModelsCheckedAt < CODEX_MODELS_TTL_MS) return false;
  _codexModelsCheckedAt = Date.now();
  return codexProvider.refreshCatalog();
}
refreshCodexModelCatalog({ force: true });

// 写成函数而不是常量，理由同 agyDefaultModels：让它跟着目录刷新走。
// 用户存下来的 profile 每次读都拿这三个值强制覆盖一遍（见 normalizeProfiles）。
function codexDefaultModels() {
  refreshCodexModelCatalog();
  return codexProvider.defaultModels();
}

/* codex 0.153 起会把启动期的提醒当成一条 error item 发出来，桌面端于是每开一轮
   对话先弹一张红色的「Codex 错误」卡片。其中「Under-development features enabled:
   respect_system_proxy」这条它自己给了开关，这里按 --config 传进去。

   刻意不去改 ~/.codex/config.toml：那是用户自己的全局配置（respect_system_proxy
   是他为走代理特意开的），改了会连他在命令行里的提醒一起吞掉。走 SDK 的 config
   只作用于本应用起的这些进程。

   压不掉的那几条（比如技能描述被截断的提醒）在 providers/codex.js 里按内容过滤。 */
const CODEX_CLIENT_OPTIONS = { config: { suppress_unstable_features_warning: true } };

/* ChatGPT 通道默认走常驻 app-server（见 runCodexPersistent）。出问题时把
   CODEX_PERSISTENT 设成 0，退回每轮 spawn 的 SDK 路径。

   两条永远只跑一条：上次常驻退出生产，原因正是它和 SDK 并联，两条生命周期
   同时写一条 thread 撞了 active writer 冲突。这个开关是「二选一」，不是并联。 */
const CODEX_USE_PERSISTENT = process.env.CODEX_PERSISTENT !== "0";

function reasoningEffort(value, provider) {
  if (provider === "codex" && (value === "ultra" || value === null)) return value;
  if (EFFORT_LEVELS.has(value)) return value;
  return provider === "codex" ? codexProvider.DEFAULT_CHAT_EFFORT : "medium";
}

function codexServiceTier(speed) {
  return speed === "fast" ? "priority" : "default";
}

const CODEX_PROFILE_NAME = "ChatGPT 会员";
const LEGACY_CODEX_PROFILE_NAMES = new Set([
  "Codex（GPT 会员）",
  "GPT（Codex 会员）",
  "GPT 会员",
]);
function normalizeCodexProfileName(name) {
  const value = typeof name === "string" ? name.trim() : "";
  return !value || LEGACY_CODEX_PROFILE_NAMES.has(value) ? CODEX_PROFILE_NAME : value;
}

// Antigravity CLI（agy）没有 Node SDK，只能起子进程读 stream-json。
// `agy models` 列出来的 slug 都带推理档位后缀（gemini-3.8-flash-high/low），
// 但那是「模型 × 档位」的组合，拿它填三档会让下拉里出现两个同名模型。
// 不带后缀的名字同样可用且能配 --effort，所以三档只放三个真模型，
// 推理档位交回界面上的 effort 选择器。
// 界面上的模型菜单由 agyProvider.menuModels() 从模型目录里推，这三档只剩两个
// 用处：账号卡片上显示这个通道主要跑什么，以及派发时的默认模型。
//
// 写成函数而不是常量，是为了让它跟着目录刷新走——新模型出来的那天这里、账号卡片、
// 用户存下来的 profile（normalizeProfiles 每次读都拿这三个值强制覆盖一遍）
// 一起变新，一行代码都不用改。
function agyDefaultModels() {
  return agyProvider.defaultModels();
}

const PROVIDER_PRESETS = {
  anthropic:  { baseUrl: "",                                    opusModel: "claude-opus-5-5",                 sonnetModel: "claude-sonnet-5-5",                haikuModel: "claude-haiku-5-5" },
  deepseek:   { baseUrl: "https://api.deepseek.com/anthropic", opusModel: "deepseek-v4-pro[1m]",            sonnetModel: "deepseek-v4-pro[1m]",             haikuModel: "deepseek-flash" },
  openrouter: { baseUrl: "https://openrouter.ai/api",          opusModel: "~anthropic/claude-opus-latest",   sonnetModel: "~anthropic/claude-sonnet-latest",  haikuModel: "~anthropic/claude-haiku-latest" },
  // getter：同 antigravity，目录刷新后取到的就是新的
  get codex() { return { baseUrl: "", ...codexDefaultModels() }; },
  // getter：目录刷新后取到的就是新的，别在这里把值定死
  get antigravity() { return { baseUrl: "", ...agyDefaultModels() }; },
};
const PROVIDER_GOOD_AT = {
  claude: "综合能力强，写代码和长文本理解均衡",
  anthropic: "综合能力强，写代码和长文本理解均衡",
  deepseek: "长链条推理、算法与数学、疑难 bug 根因分析",
  openrouter: "按所配置模型处理通用推理、写作与代码任务",
  codex: "大范围重构、需要反复跑测试收敛的任务、复杂多文件实现",
  antigravity: "超长上下文通读、跨文档梳理与第二视角复核",
  custom: "按所配置模型处理专项任务",
};
// 靠各自 CLI 的登录跑，不需要用户填 API Key 的那几家
const SUBSCRIPTION_PROVIDERS = new Set(["claude", "codex", "antigravity"]);
function isSubscriptionProvider(provider) {
  return SUBSCRIPTION_PROVIDERS.has(provider);
}
const CLAUDE_COMPAT_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  // 剥离从父进程继承来的陈旧 PWD：本服务可能从 clawapp/claude-chat 目录启动，
  // 若把该 PWD 透传给 agent，Claude 会误报工作目录（实际 cwd 已由 SDK 设为 vault）。
  "PWD",
  "OLDPWD",
];

// ── Session persistence ───────────────────────────────────
try {
  if (existsSync(SESSION_FILE)) {
    session.sessionId = JSON.parse(readFileSync(SESSION_FILE, "utf8")).sessionId ?? null;
    if (session.sessionId) console.log(`Restored session: ${session.sessionId}`);
  }
} catch { }

/* 三个槽的 save* 都带一个可选的 profileId：这条会话是哪个账号建的。
   不传（setSession 按对话记录恢复时）就看 id 变没变——没变说明还是原来那条，
   归属照旧；变了就不知道是谁的，记成 null，见 releaseForeignNativeSession。 */
function saveSession(id, profileId) {
  if (profileId !== undefined) session.sessionProfileId = profileId;
  else if (id !== session.sessionId) session.sessionProfileId = null;
  session.sessionId = id;
  try { writeFileSync(SESSION_FILE, JSON.stringify({ sessionId: session.sessionId }), "utf8"); } catch { }
}

function clearSession() {
  session.sessionId = null;
  session.sessionProfileId = null;
  try { writeFileSync(SESSION_FILE, JSON.stringify({ sessionId: null }), "utf8"); } catch { }
}

// ── Codex thread persistence ───────────────────────────────
const CODEX_THREAD_FILE = join(DATA_DIR, `codex-thread-${PORT}.json`);
try {
  if (existsSync(CODEX_THREAD_FILE)) {
    session.codexThreadId = JSON.parse(readFileSync(CODEX_THREAD_FILE, "utf8")).threadId ?? null;
    if (session.codexThreadId) console.log(`Restored codex thread: ${session.codexThreadId}`);
  }
} catch { }

function saveCodexThread(id, profileId) {
  if (profileId !== undefined) session.codexThreadProfileId = profileId;
  else if (id !== session.codexThreadId) session.codexThreadProfileId = null;
  session.codexThreadId = id;
  try { writeFileSync(CODEX_THREAD_FILE, JSON.stringify({ threadId: id }), "utf8"); } catch { }
}

function clearCodexThread() {
  session.codexThreadId = null;
  session.codexThreadProfileId = null;
  try { writeFileSync(CODEX_THREAD_FILE, JSON.stringify({ threadId: null }), "utf8"); } catch { }
}

// ── Provider 归一化（Codex / Antigravity）──────────────────
// 事件翻译已抽到 providers/ 下，协议本身写在 providers/wire.js 里。
// 这里保留原有函数名做薄包装，调用点一处都不用动。
const isCodexAuthAvailable = codexProvider.isAuthAvailable;
const codexSandboxMode = codexProvider.sandboxMode;
const codexItemText = codexProvider.itemText;
const codexToolName = codexProvider.toolName;
const codexToolInput = codexProvider.toolInput;
const codexContentBlock = codexProvider.contentBlock;
const codexRetryStatusText = codexProvider.retryStatusText;
const codexTurnFailureMessage = codexProvider.turnFailureMessage;

function sendCodexItemEvent(send, eventType, item) {
  for (const ev of codexProvider.itemEvents(eventType, item)) send(ev);
}

const findAgyBinary = agyProvider.findBinary;
const isAgyAuthAvailable = agyProvider.isAuthAvailable;
const agyModeFlag = agyProvider.modeFlag;
const learnAgyEffortsFromError = agyProvider.learnEffortsFromError;
const agyEffortForModel = agyProvider.effortForModel;
const agyToolInput = agyProvider.toolInput;
const agyToolOutput = agyProvider.toolOutput;
const agyToolName = agyProvider.toolName;

// ── Antigravity CLI（agy）────────────────────────────────
// 官方没出 Node SDK（只有 Python 版，而且那个不认 CLI 的登录、只认 API key），
// 所以这里走官方文档化的 headless 模式：起子进程，读 stream-json。
const AGY_CONV_FILE = join(DATA_DIR, `agy-conversation-${PORT}.json`);
try {
  if (existsSync(AGY_CONV_FILE)) {
    session.agyConversationId = JSON.parse(readFileSync(AGY_CONV_FILE, "utf8")).conversationId ?? null;
    if (session.agyConversationId) console.log(`Restored agy conversation: ${session.agyConversationId}`);
  }
} catch { }

function saveAgyConversation(id, profileId) {
  if (profileId !== undefined) session.agyConversationProfileId = profileId;
  else if (id !== session.agyConversationId) session.agyConversationProfileId = null;
  session.agyConversationId = id;
  try { writeFileSync(AGY_CONV_FILE, JSON.stringify({ conversationId: id }), "utf8"); } catch { }
}

function clearAgyConversation() {
  session.agyConversationId = null;
  session.agyConversationProfileId = null;
  try { writeFileSync(AGY_CONV_FILE, JSON.stringify({ conversationId: null }), "utf8"); } catch { }
}


// agy 抛上来的原文有些对用户毫无意义（"Agent execution terminated due to error."），
// 真正的线索有时在它自己的 cli.log 里，有时只在会话库
// ~/.gemini/antigravity-cli/conversations/<id>.db 的 steps.error_details 里
//（cli.log 只是启动/网络层的 info 日志，工具调用失败细节不进这份日志）。
// 已知的几种翻译成人话，并给出下一步该干什么。
function explainAgyFailure(raw) {
  const text = String(raw || "");
  if (/is not recognized as a known model/i.test(text)) {
    /* 目录缓存还没过期就赶上模型下线，才会把下线的名字传过去。这时候马上刷新：
       下一轮 resolveAgyModel 拿到新目录，自己就会换到能用的模型。 */
    void refreshAgyModelCatalog({ force: true });
    return "Antigravity 那边已经下线了这个模型。模型清单正在刷新，重发一次会自动换到能用的模型。";
  }
  if (/invalid UTF-8/i.test(text)) {
    // 实测过：坏内容不会留在会话历史里连累后面几轮，重发一次通常就好了
    return "Antigravity 请求失败：这轮读到的内容里有不是 UTF-8 编码的文本，模型侧拒收了。"
      + "多半是 agent 翻到了非 UTF-8 的文件（打包产物、老编码的文档都可能）。"
      + "重发一次通常就好；如果反复撞上，让它绕开那个目录。";
  }
  if (/Agent execution terminated/i.test(text)) {
    return `Antigravity 中止了这一轮：${text} `
      + "具体原因在 ~/.gemini/antigravity-cli/cli.log 的末尾；如果反复出现，先重置对话试试。";
  }
  if (/quota|rate limit|resource exhausted/i.test(text)) {
    // Antigravity 的额度按模型家族分开算：Claude 那档用完时 Gemini 往往还能跑
    return `Antigravity 额度或频率受限：${text} `
      + "这个额度是按模型分组计的（Gemini、Claude/GPT，Pro 计划下 Gemini 4 Argon 还单独一组），换一组模型通常还能继续。";
  }
  if (/not a valid artifact path/i.test(text)) {
    // 实锤过（翻会话库 steps.error_details 查到的）：模型自己给 write_to_file
    // 调用附加了 ArtifactMetadata（UserFacing: true），agy 就把这次写文件当成
    // "artifact 产物"校验，要求路径必须在 brain/<conversation-id>/ 下，跟
    // TargetFile 给的真实 vault 路径打架，不是我们传的 cwd/--add-dir 有问题。
    return "Antigravity 中止了这一轮：模型想把这次写文件标成「artifact 产物」，"
      + "但目标路径是 vault 里的真实文件，跟 agy 只认 brain 目录的 artifact 规则冲突，整轮请求被拒。"
      + "重新问一遍，明确告诉它「直接写文件，不是做 artifact/画布」，通常能避开。";
  }
  const missingFile = /failed to read file: open (.+?): (?:The system cannot find the file specified|no such file or directory)/i.exec(text);
  if (missingFile) {
    /* agy 在「声明权限」阶段就会去打开模型点名的文件，文件不在就整轮失败，
       原始报错是一长串 declaring permissions / convert tool call 的内部链路，
       真正有用的只有最后那个路径。实测撞到的一次：模型把
       00-AI破局总结报告.md 记成了 00-总结报告.md。 */
    return `Antigravity 这一轮想读一个不存在的文件：\n${missingFile[1]}\n`
      + "路径是模型自己拼的，文件名带中文或者它凭印象补全时最容易错一两个字。"
      + "把准确路径贴给它，或者让它先列一下目录再读。";
  }
  return `Antigravity 请求失败：${text}`;
}

/* 前端的模型选择器按 profile 切换，但对话历史里可能残留另一家的模型名，
   也可能残留一个 agy 那边已经下线的版本。具体怎么分辨在 agyProvider.resolveModel，
   用不了的名字退回这个账号的默认模型。 */
function resolveAgyModel(requested, profile) {
  const fallback = agyProvider.upgradeLegacyModel(profile?.sonnetModel || agyDefaultModels().sonnetModel);
  if (typeof requested !== "string" || !requested.trim()) return fallback;
  return agyProvider.resolveModel(requested.trim()) ?? fallback;
}


/* 一次性那条路（runAgy）只能从命令行参数收 prompt，而 Windows 的命令行有
   32767 字符上限，长输入必须先落盘再让 agy 自己去读。

   常驻那条路走 stdin，本来没有这个限制；但两条路共用 composeAgyPrompt，
   而且落盘之后 agy 是用 view_file 读的，读到的内容两边一致。等哪天一次性
   那条路退役了，这里可以连同落盘一起去掉。 */
const AGY_INLINE_PROMPT_LIMIT = 12000;

function writeAgyTempFile(prefix, buffer, ext) {
  const path = join(DATA_DIR, `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`);
  writeFileSync(path, buffer);
  return path;
}

// 图片和超长文本都落成临时文件，让 agy 用自己的 view_file 去读——
// 它读图是走工具而不是走多模态入参，实测能正确描述图片内容
function composeAgyPrompt({ prompt, images = [] }) {
  const temps = [];
  let text = typeof prompt === "string" ? prompt : String(prompt ?? "");
  if (images.length > 0) {
    const paths = [];
    for (const img of images) {
      const ext = (img.mediaType || "image/png").split("/")[1] || "png";
      const path = writeAgyTempFile("agy-img", Buffer.from(img.data, "base64"), ext);
      temps.push(path);
      paths.push(path);
    }
    text = `用户随这条消息附了 ${paths.length} 张图片，请先用 view_file 逐个读取，再回答：\n`
      + paths.map(p => `- ${p}`).join("\n")
      + `\n\n${text}`;
  }
  if (text.length > AGY_INLINE_PROMPT_LIMIT) {
    const path = writeAgyTempFile("agy-prompt", Buffer.from(text, "utf8"), "md");
    temps.push(path);
    text = `用户这轮的完整输入较长，已存到 ${path}。请先用 view_file 读完整个文件，再按文件里的指令回答。`;
  }
  return { text, temps };
}

// 不再有超时兜底，进程只能靠停止按钮或本进程退出来收。sidecar 被杀时
// 子进程会变孤儿挂在后台继续烧额度，所以登记下来统一清。
const ACTIVE_AGY_PROCESSES = new Set();
/* codex 的常驻 app-server 同理，而且它底下还挂着 config.toml 里那几个 MCP
   server，留成孤儿比 agy 更贵。 */
const ACTIVE_CODEX_PROCESSES = new Set();

// 走的是 process.on("exit")，回调必须同步做完——异步 spawn 的 taskkill
// 在父进程退出时不一定还来得及跑，所以这里用 spawnSync
function killAllCliProcesses() {
  for (const proc of [...ACTIVE_AGY_PROCESSES, ...ACTIVE_CODEX_PROCESSES]) {
    try {
      if (proc.exitCode !== null || proc.signalCode !== null) continue;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        proc.kill("SIGTERM");
      }
    } catch { /* 退出路径上尽力而为 */ }
  }
  ACTIVE_AGY_PROCESSES.clear();
  ACTIVE_CODEX_PROCESSES.clear();
}

/* Windows 上 proc.kill() 只杀进程自己，它起的那些子进程会留下来：agy 是
   run_command 的 shell，codex 是 config.toml 里那几个 MCP server。都得走
   taskkill /T 把整棵树收掉。 */
function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const killDirectly = () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try { proc.kill("SIGTERM"); } catch { /* 已退出 */ }
  };
  if (process.platform === "win32") {
    try {
      const taskkill = spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      taskkill.once("error", killDirectly);
      taskkill.once("close", code => { if (code !== 0) killDirectly(); });
      return;
    } catch { /* taskkill 不可用时结束直接持有的进程 */ }
  }
  killDirectly();
}

/* ── 常驻 agy 进程 ──────────────────────────────────────────
   起一次 agy 要 11~20 秒（实测，见 agy-runtime.js 顶部），原来每轮都重付。
   下面这套让主对话走常驻：参数没变、会话没换，就往同一条 stdin 再写一行。
   派发（executeProviderDispatch）仍走上面那个一次性的 runAgy——它每次的
   cwd/模型都可能不同，本来就是一次性任务，常驻没有意义。 */

/** 收掉这个对话的常驻 agy 进程。没建过就什么都不做，别把它顺手建出来。 */
function killAgyRuntime() {
  if (!session.hasAgyRuntime) return;
  try { session.agyRuntime.kill(); } catch { /* 已经没了就算了 */ }
}

/**
 * 用常驻进程跑一轮，把 CLI 的结束状态交给调用方处理。
 *
 * 两种情况会自动重起再试一次，都只在「这一轮一个字都还没吐出来」时才做，
 * 免得把已经执行过的工具调用重放一遍：
 *   1. 档位表过期——agy 在启动阶段就拒绝，改表后重试（同 runAgy 的老逻辑）
 *   2. 进程在写完 stdin 后立刻没了——常驻进程可能是上一轮之后被外力收掉的，
 *      这种情况下重起一个是对的，不该让用户看到一条莫名其妙的报错
 */
const ORCHESTRATOR_BRIDGE_PATH = join(__dirname, "orchestrator-mcp-bridge.js");

function orchestratorBridgeEnv(cwd) {
  const apiHost = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  const livePort = (typeof http?.address === "function" && http.address()?.port) || PORT;
  return {
    INKFELLOW_API_BASE: `http://${apiHost}:${livePort}`,
    ...(DESKTOP_AGENT_TOKEN ? { INKFELLOW_DESKTOP_TOKEN: DESKTOP_AGENT_TOKEN } : {}),
    INKFELLOW_PARENT_CONV_ID: STRATEGIST_CONVERSATION_ID,
    ...(cwd ? { INKFELLOW_VAULT_CWD: cwd } : {}),
  };
}

/**
 * 为 Antigravity (agy) 的 Fellow 主对话生成临时插件目录（放 DATA_DIR 下，不污染 Vault），
 * 仅在 Fellow 主对话通过 --add-dir 挂载，让 Gemini/agy 原生拥有 dispatch_task 等工单工具。
 */
function ensureAgyStrategistPluginDir(cwd) {
  const root = join(DATA_DIR, "agy-strategist-plugin");
  const pluginDir = join(root, ".agents", "plugins", "inkfellow-orchestrator");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "inkfellow-orchestrator" }, null, 2), "utf8");
  writeFileSync(join(pluginDir, "mcp_config.json"), JSON.stringify({
    mcpServers: {
      orchestrator: {
        command: process.execPath,
        args: [ORCHESTRATOR_BRIDGE_PATH],
        env: orchestratorBridgeEnv(cwd),
      },
    },
  }, null, 2), "utf8");
  return root;
}

/** 为 Codex app-server 的 Fellow 主对话构造 -c MCP 参数，仅挂载给 Fellow 主对话。 */
function codexStrategistMcpArgs(cwd) {
  const envObj = orchestratorBridgeEnv(cwd);
  const tomlStr = (v) => JSON.stringify(String(v));
  const envEntries = Object.entries(envObj).map(([k, v]) => `${k}=${tomlStr(v)}`).join(", ");
  return [
    "-c", `mcp_servers.orchestrator.command=${tomlStr(process.execPath)}`,
    "-c", `mcp_servers.orchestrator.args=[${tomlStr(ORCHESTRATOR_BRIDGE_PATH)}]`,
    "-c", `mcp_servers.orchestrator.env={${envEntries}}`,
  ];
}

async function runAgyPersistent({
  prompt,
  images = [],
  cwd,
  model,
  effort = "medium",
  permissionMode = DEFAULT_PERMISSION_MODE,
  extraAddDirs = [],
  signal = null,
  onEvent = null,
  onSession = null,
}) {
  const bin = findAgyBinary();
  if (!bin) throw new Error("没有找到 Antigravity CLI（agy），请先安装并登录，或用 AGY_BIN 指定可执行文件路径。");

  let composed;
  try {
    composed = composeAgyPrompt({ prompt, images });
  } catch (err) {
    throw new Error(`准备 Antigravity 输入失败：${String(err?.message || err)}`);
  }
  const { text: finalPrompt, temps } = composed;

  /* 「这一轮已经吐过东西了吗」。重试的前提是没吐过——否则重发会把上半轮
     已经执行过的工具调用再跑一遍。放在 attempt 外面，因为 attempt 抛异常时
     解构赋值不会执行，写在里面就带不出来。 */
  let produced = false;

  const attempt = async () => {
    const runtime = session.agyRuntime;
    const resumeConversationId = session.agyConversationId;
    const signature = agyRuntimeSignature({ bin, cwd, model, effort, permissionMode, extraAddDirs });
    const reusable = runtime.started && agyRuntimeReusable(runtime, signature, resumeConversationId);
    if (runtime.proc && !reusable) await stopRuntime(runtime);
    /* 每轮记一句「接着用」还是「重起」。常驻这条路一旦悄悄失效，用户只会觉得
       「怎么又变慢了」，没有别的信号能看出来。 */
    console.log(`[agy] ${reusable ? "复用常驻进程" : "起新进程"}（会话 ${resumeConversationId ?? "新建"}）`);
    if (!runtime.started) {
      const args = agyPersistentArgs({ cwd, model, effort, permissionMode, resumeConversationId, extraAddDirs });
      try {
        runtime.start({
          signature,
          resumeConversationId,
          spawn: () => {
            const proc = spawnWithHiddenConsole(bin, args, {
              cwd: cwd || undefined,
              windowsHide: true,
              // 隐藏控制台由启动器预先创建，agy 的后续命令可以继承它。
              env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
            });
            // sidecar 被杀时子进程会变孤儿挂在后台继续烧额度，登记下来统一清
            ACTIVE_AGY_PROCESSES.add(proc);
            proc.on("close", () => ACTIVE_AGY_PROCESSES.delete(proc));
            return proc;
          },
        });
      } catch (err) {
        throw new Error(`启动 Antigravity CLI 失败：${String(err?.message || err)}`);
      }
    }
    return runtime.runTurn({
      message: { event: "user", message: { role: "user", content: [{ type: "text", text: finalPrompt }] } },
      onSession,
      onEvent: (ev) => {
        produced = true;
        if (onEvent) onEvent(ev);
      },
      signal,
    });
  };

  try {
    try {
      return await attempt();
    } catch (err) {
      /* 只有「进程在这一轮里没了、而且一个字都没吐出来」才重来一次。
         这涵盖两种真实情况：档位表过期（agy 在启动阶段就拒绝，learnEfforts
         顺手把表改对）、以及上一轮之后进程被外力收掉。其余的错误照实报，
         重试解决不了还多烧一次额度。 */
      if (err?.name === "AbortError" || produced || !err?.agyProcessDied) throw err;
      const message = String(err?.message || err);
      if (learnAgyEffortsFromError(model, message)) {
        console.log(`Antigravity effort table corrected for ${model}, retrying once`);
      } else {
        console.log(`agy 常驻进程这轮没能起来，重起一个再试：${message.slice(0, 200)}`);
      }
      killAgyRuntime();
      return await attempt();
    }
  } finally {
    for (const path of temps) {
      try { unlinkSync(path); } catch { /* 已经不在就算了 */ }
    }
  }
}

/* ── 常驻 codex 进程 ────────────────────────────────────────
   codex-sdk 每轮 runStreamed 都 spawn 一个 `codex exec`，光进程起停就约 10 秒
   （实测数据和 WebSocket 那层的理由写在 codex-runtime.js 顶部）。下面这套让
   ChatGPT 通道走常驻 app-server：参数没变就往同一个进程再发一次 turn/start。

   ── 参数放在哪一层（2026-09-22 拿真实 app-server 逐个验过）──
     thread/start   cwd、approvalPolicy、model
     turn/start     effort、sandboxPolicy
   放错层会**静默失效**：app-server 对认不出的字段一律忽略，不报错。代价最大的
   是 sandboxPolicy——放去 thread/start 就等于 plan 档位不再只读，界面上还一切
   正常。所以这几个键各自待在哪儿是验出来的，别随手挪。 */

/** permissionMode 推出来的 sandbox 档位 → app-server 认的那个 enum。 */
const CODEX_SANDBOX_POLICY = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};

const requireFromServer = createRequire(import.meta.url);
const CODEX_TARGET_TRIPLES = {
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
};
const CODEX_PLATFORM_PACKAGES = {
  "x86_64-pc-windows-msvc": "@openai/codex-win32-x64",
  "aarch64-pc-windows-msvc": "@openai/codex-win32-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
};

let _codexBinary;
/**
 * SDK 自带的那个 codex 二进制在哪。
 *
 * 常驻这条路自己 spawn，不经过 codex-sdk，所以得把它的定位逻辑复刻一遍——
 * 它没把 findCodexPath 导出来。codex-path 那个目录要进 PATH，里面是 codex
 * 自己要用的 rg.exe 之类。
 */
function findCodexBinary() {
  if (_codexBinary !== undefined) return _codexBinary;
  const override = process.env.CODEX_APP_SERVER_BIN;
  if (override) return (_codexBinary = { bin: override, pathDirs: [] });
  const triple = CODEX_TARGET_TRIPLES[`${process.platform}-${process.arch}`];
  const platformPackage = triple ? CODEX_PLATFORM_PACKAGES[triple] : null;
  if (!platformPackage) return (_codexBinary = null);
  try {
    const codexRequire = createRequire(requireFromServer.resolve("@openai/codex/package.json"));
    const root = join(dirname(codexRequire.resolve(`${platformPackage}/package.json`)), "vendor", triple);
    const bin = join(root, "bin", process.platform === "win32" ? "codex.exe" : "codex");
    if (!existsSync(bin)) return (_codexBinary = null);
    const pathDir = join(root, "codex-path");
    return (_codexBinary = { bin, pathDirs: existsSync(pathDir) ? [pathDir] : [] });
  } catch {
    return (_codexBinary = null);
  }
}

const CLAUDE_PLATFORM_PACKAGES = {
  "win32-x64": "@anthropic-ai/claude-agent-sdk-win32-x64",
  "win32-arm64": "@anthropic-ai/claude-agent-sdk-win32-arm64",
  "darwin-x64": "@anthropic-ai/claude-agent-sdk-darwin-x64",
  "darwin-arm64": "@anthropic-ai/claude-agent-sdk-darwin-arm64",
  "linux-x64": "@anthropic-ai/claude-agent-sdk-linux-x64",
  "linux-arm64": "@anthropic-ai/claude-agent-sdk-linux-arm64",
};

let _claudeBinary;
/**
 * 定位随安装包内置的 claude 二进制，优先于系统 PATH 上的全局 CLI。
 * 这样全新电脑即使没装过全局 Claude Code，也能查状态并一键完成会员登录；
 * 同时与本机 ~/.claude（macOS 钥匙串）共享同一份登录态，已登录时自动复用。
 */
function findClaudeBinary() {
  if (_claudeBinary !== undefined) return _claudeBinary;
  const override = process.env.CLAUDE_CLI_BIN;
  if (override && existsSync(override)) return (_claudeBinary = override);
  const pkg = CLAUDE_PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
  if (!pkg) return (_claudeBinary = null);
  try {
    const sdkRequire = createRequire(requireFromServer.resolve("@anthropic-ai/claude-agent-sdk/package.json"));
    const root = dirname(sdkRequire.resolve(`${pkg}/package.json`));
    const bin = join(root, process.platform === "win32" ? "claude.exe" : "claude");
    if (existsSync(bin)) return (_claudeBinary = bin);
  } catch { }
  return (_claudeBinary = null);
}

/** 收掉这个对话的常驻 codex 进程。没建过就什么都不做，别把它顺手建出来。 */
function killCodexRuntime() {
  if (!session.hasCodexRuntime) return;
  try { session.codexRuntime.kill(); } catch { /* 已经没了就算了 */ }
}

/* 空闲回收。常驻进程连它底下那几个 MCP server 一共约 170MB（实测），人聊完
   走开之后一直占着不合适。

   纯粹为了省内存，跟连接稳不稳定无关——实测 WebSocket 空闲 30 分钟仍是同一条，
   不需要靠重启来保活。所以阈值往长了取：真要回收错了，代价只是下次重付一次
   7~8 秒的启动。 */
const CODEX_IDLE_SHUTDOWN_MS = 30 * 60_000;

function scheduleCodexIdleShutdown() {
  const owner = sessions.current();
  if (owner.codexIdleTimer) clearTimeout(owner.codexIdleTimer);
  owner.codexIdleTimer = setTimeout(() => {
    owner.codexIdleTimer = null;
    // 拿 has 判断，别把一个已经收掉的 runtime 顺手又建出来
    if (!owner.hasCodexRuntime) return;
    if (owner.codexRuntime.busy) return;   // 还在跑就让它跑完，下一轮结束会重新排期
    console.log("[codex] 空闲超时，收掉常驻进程");
    try { owner.codexRuntime.kill(); } catch { /* 已经没了就算了 */ }
  }, CODEX_IDLE_SHUTDOWN_MS);
  owner.codexIdleTimer.unref?.();
}

/** app-server 的通知 → 前端认识的 wire 事件。认不出的一概丢掉，别渲染成怪卡片。 */
function emitCodexAppServerEvent(method, params, send) {
  if (method === "turn/started") {
    send({ type: "system", subtype: "status", status: "requesting" });
    return;
  }
  const sdkMethod = codexProvider.fromAppServerMethod(method);
  if (!sdkMethod) return;
  /* 用户自己那条消息会以 userMessage item 回放一遍（SDK 那条路不回放）。
     fromAppServerItem 认不出它而给 null，正好——界面上早就有了。 */
  const item = codexProvider.fromAppServerItem(params?.item);
  if (!item) return;
  sendCodexItemEvent(send, sdkMethod, item);
}

/**
 * 用常驻进程跑一轮 codex。调用方不用关心进程是新起的还是接着用的。
 *
 * 和 agy 那条一样，只在「这一轮一个字都还没吐出来」时才自动重起重试一次——
 * 常驻进程可能是上一轮之后被外力收掉的，那种情况下重起是对的；已经吐过东西
 * 就绝不能重放，否则上半轮执行过的命令会再跑一遍。
 */
async function runCodexPersistent({
  prompt,
  // 要接的 thread 没接上、app-server 另起了一条时用它算出要发的那份：新 thread 什么都不记得
  freshPrompt = () => prompt,
  images = [],
  cwd,
  model = null,
  effort = "medium",
  serviceTierForTurn = "default",
  permissionMode = DEFAULT_PERMISSION_MODE,
  extraArgs = [],
  threadId = null,
  signal = null,
  onEvent = null,
  onThread = null,
  onBoundary = null,
}) {
  const found = findCodexBinary();
  if (!found) throw new Error("没有找到 Codex CLI 的可执行文件，请确认 @openai/codex 的可选依赖装全了。");

  // codex 只认本地文件形式的图片，base64 得先落盘
  const tempImages = [];
  const imageInputs = [];
  for (const img of images) {
    const ext = ({
      "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png",
      "image/gif": "gif", "image/webp": "webp",
    })[String(img.mediaType || "").toLowerCase()] || "png";
    const tmpPath = join(DATA_DIR, `codex-img-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`);
    writeFileSync(tmpPath, Buffer.from(img.data, "base64"));
    tempImages.push(tmpPath);
    imageInputs.push({ type: "localImage", path: tmpPath });
  }

  const sandboxPolicy = { type: CODEX_SANDBOX_POLICY[codexSandboxMode(permissionMode)] ?? "workspaceWrite" };
  let produced = false;

  const attempt = async () => {
    const runtime = session.codexRuntime;
    const signature = codexRuntimeSignature({ bin: found.bin, cwd, permissionMode, extraArgs });
    const reusable = codexRuntimeReusable(runtime, signature);
    if (runtime.proc && !reusable) await stopRuntime(runtime);
    /* 每轮记一句「接着用」还是「重起」。常驻这条路一旦悄悄失效，用户只会觉得
       「怎么又变慢了」，没有别的信号能看出来。 */
    console.log(`[codex] ${reusable ? "复用常驻进程" : "起新进程"}（thread ${threadId ?? "新建"}）`);
    if (!runtime.started) {
      runtime.start({
        signature,
        spawn: () => {
          const env = { ...process.env, NO_COLOR: "1" };
          if (found.pathDirs.length) env.PATH = `${found.pathDirs.join(";")};${env.PATH ?? ""}`;
          const proc = spawn(found.bin, ["app-server", ...extraArgs], {
            cwd: cwd || undefined,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
          // sidecar 被杀时子进程会变孤儿挂在后台，登记下来统一清
          ACTIVE_CODEX_PROCESSES.add(proc);
          proc.on("close", () => ACTIVE_CODEX_PROCESSES.delete(proc));
          return proc;
        },
      });
      await runtime.initialize({ name: "inkfellow", version: "1.0.0" });
    }
    const ensured = await runtime.ensureThread({
      threadId,
      params: { cwd, approvalPolicy: "never", ...(model ? { model } : {}) },
    });
    if (onThread && ensured.threadId && ensured.threadId !== threadId) onThread(ensured.threadId);
    /* 旧 thread 确认不存在或历史已损坏时，ensureThread 会另起一条（见 codex-runtime.js）。
       prompt 是按「能续接」算的，只带了它错过的那段甚至什么都没带——发进一条
       空白的新 thread，就等于让它从零开始还以为自己记得。 */
    const text = threadId && !ensured.resumed ? freshPrompt() : prompt;
    if (text !== prompt) console.log(`[codex] thread ${threadId} 没能续接，另起的新 thread 补上整段对话记录`);
    const input = [...imageInputs, { type: "text", text }];
    const run = await runtime.runTurn({
      input,
      /* model 在 thread/start 那层只管新开的 thread。接着用手上这条时 ensureThread
         一个请求都不发，对话中途换的模型就落不下去——turn/start 也认 model
         （TurnStartParams：Override the model for this turn and subsequent turns），
         每轮带上，换模型才真的生效。 */
      params: { effort, serviceTierForTurn, sandboxPolicy, ...(model ? { model } : {}) },
      signal,
      onEvent: (method, params) => {
        produced = true;
        if (onEvent) emitCodexAppServerEvent(method, params, onEvent);
        if (onBoundary && (method === "turn/started" || (method === "item/completed"
          && ["commandExecution", "fileChange", "mcpToolCall", "webSearch", "functionCallOutput", "dynamicToolCall"].includes(params?.item?.type)))
          && (!params.threadId || params.threadId === runtime.threadId)
          && (!params.turnId || params.turnId === runtime.turnId)) {
          onBoundary(method);
        }
      },
    });
    return { ...run, threadId: ensured.threadId };
  };

  try {
    try {
      return await attempt();
    } catch (err) {
      if (err?.name === "AbortError" || produced || !err?.codexProcessDied) throw err;
      console.log(`codex 常驻进程这轮没能起来，重起一个再试：${String(err?.message || err).slice(0, 200)}`);
      killCodexRuntime();
      return await attempt();
    }
  } finally {
    // 这一轮收场了就重新排期：下一轮来之前空太久，进程自己会退掉
    scheduleCodexIdleShutdown();
    for (const path of tempImages) {
      try { unlinkSync(path); } catch { /* 已经不在就算了 */ }
    }
  }
}

/**
 * 起一个 agy 子进程跑完一轮，把 stream-json 逐行喂给 onEvent。
 * 主对话和跨厂商派发共用这一个入口，区别只在各自怎么翻译事件。
 *
 * 档位表过期时 agy 会在启动阶段就拒绝（还没产生任何输出），这种失败按它给的
 * 提示改表后重跑一次——对用户来说只是慢了一拍，不会看到一条莫名其妙的报错。
 */
async function runAgy(options) {
  try {
    return await runAgyOnce(options);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    if (!learnAgyEffortsFromError(options?.model, String(err?.message || err))) throw err;
    console.log(`Antigravity effort table corrected for ${options.model}, retrying once`);
    return await runAgyOnce(options);
  }
}

function runAgyOnce({
  prompt,
  images = [],
  cwd,
  model,
  effort = "medium",
  permissionMode = DEFAULT_PERMISSION_MODE,
  resumeConversationId = null,
  signal = null,
  onEvent = null,
  onSession = null,
}) {
  return new Promise((resolve, reject) => {
    const bin = findAgyBinary();
    if (!bin) {
      reject(new Error("没有找到 Antigravity CLI（agy），请先安装并登录，或用 AGY_BIN 指定可执行文件路径。"));
      return;
    }

    let composed;
    try {
      composed = composeAgyPrompt({ prompt, images });
    } catch (err) {
      reject(new Error(`准备 Antigravity 输入失败：${String(err?.message || err)}`));
      return;
    }
    const { text: finalPrompt, temps } = composed;

    const args = [
      "-p", finalPrompt,
      "--output-format", "stream-json",
      "--print-timeout", AGY_PRINT_TIMEOUT,
      "--mode", agyModeFlag(permissionMode),
      // headless 下没人能点授权弹窗，不放行的话工具会一直等到 print-timeout。
      // plan 模式靠上面的 --mode 限制它别动文件，而不是靠权限拦。
      "--dangerously-skip-permissions",
    ];
    if (model) args.push("--model", model);
    const effortFlag = agyEffortForModel(model, effort);
    if (effortFlag) args.push("--effort", effortFlag);
    if (cwd) args.push("--add-dir", cwd);
    // 不传 --add-dir 时它会跑到 ~/.gemini/antigravity-cli/scratch 里操作文件，
    // 而不是我们给的 cwd——这点官方文档没写，是实测出来的
    if (resumeConversationId) args.push("--conversation", resumeConversationId);

    let proc;
    try {
      proc = spawnWithHiddenConsole(bin, args, {
        cwd: cwd || undefined,
        windowsHide: true,
        // 隐藏控制台由启动器预先创建，agy 的后续命令可以继承它。
        env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
      });
    } catch (err) {
      reject(new Error(`启动 Antigravity CLI 失败：${String(err?.message || err)}`));
      return;
    }

    ACTIVE_AGY_PROCESSES.add(proc);
    let aborted = false;
    let settled = false;
    let conversationId = resumeConversationId || null;
    let resultPayload = null;
    let stderr = "";
    const answerParts = [];

    const cleanupTemps = () => {
      for (const path of temps) {
        try { unlinkSync(path); } catch { /* 已经不在就算了 */ }
      }
    };
    const onAbort = () => {
      aborted = true;
      killProcessTree(proc);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const detachSignal = () => {
      if (signal) { try { signal.removeEventListener("abort", onAbort); } catch { /* 老版本没有 */ } }
    };
    const noteConversation = (id) => {
      if (!id || id === conversationId) return;
      conversationId = id;
      if (onSession) { try { onSession(id); } catch { /* 记录失败不该影响本轮 */ } }
    };

    proc.stdout.setEncoding("utf8");
    let buffered = "";
    proc.stdout.on("data", (chunk) => {
      buffered += chunk;
      let idx;
      while ((idx = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, idx).trim();
        buffered = buffered.slice(idx + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.event === "init") noteConversation(ev.init?.conversation_id || ev.conversation_id);
        if (ev.event === "result") {
          resultPayload = ev.result ?? null;
          noteConversation(resultPayload?.conversation_id);
        }
        if (ev.event === "step_update") {
          const step = ev.step_update;
          noteConversation(step?.conversation_id);
          if (step?.step_type === "agent_response" && typeof step.text_delta === "string") {
            answerParts.push(step.text_delta);
          }
        }
        if (onEvent) { try { onEvent(ev); } catch { /* 单条事件翻译失败不该中断整轮 */ } }
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => { stderr += chunk; });

    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      ACTIVE_AGY_PROCESSES.delete(proc);
      detachSignal();
      cleanupTemps();
      reject(new Error(`Antigravity CLI 启动失败：${String(err?.message || err)}`));
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      ACTIVE_AGY_PROCESSES.delete(proc);
      detachSignal();
      cleanupTemps();
      if (aborted) {
        const err = new Error("Antigravity 请求已取消");
        err.name = "AbortError";
        reject(err);
        return;
      }
      if (resultPayload && resultPayload.status && resultPayload.status !== "SUCCESS") {
        const raw = resultPayload.error || resultPayload.response || `Antigravity 请求失败（${resultPayload.status}）`;
        // 失败原样记一条，不然出了问题只能翻 agy 自己的 cli.log
        console.error(`[agy] ${resultPayload.status}: ${String(raw).slice(0, 300)}`);
        reject(new Error(explainAgyFailure(raw)));
        return;
      }
      if (!resultPayload && code !== 0) {
        const raw = stderr.trim() || `Antigravity CLI 退出码 ${code}`;
        console.error(`[agy] exit ${code}: ${raw.slice(0, 300)}`);
        reject(new Error(explainAgyFailure(raw)));
        return;
      }
      resolve({
        conversationId,
        text: (resultPayload?.response ?? answerParts.join("")).trim(),
        usage: resultPayload?.usage ?? null,
      });
    });
  });
}

// Locate the Claude Code session JSONL for a given session id. The file lives under
// ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl; we glob across project dirs
// rather than re-deriving the cwd encoding, so we stay robust to path-encoding quirks.
// 额外 Claude 账号的 projects 通常链回主号那份；链接没建成、它自己记了一份的时候也得找得到。
function findSessionFile(id) {
  if (!id) return null;
  const bases = [join(mainClaudeConfigDir(), "projects")];
  for (const profile of readProfiles().profiles) {
    const dir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
    if (dir) bases.push(join(dir, "projects"));
  }
  for (const base of bases) {
    try {
      for (const dir of readdirSync(base)) {
        const p = join(base, dir, `${id}.jsonl`);
        if (existsSync(p)) return p;
      }
    } catch { }
  }
  return null;
}

// Extract plain-text conversation history from a (possibly corrupted) session file.
// We keep only user/assistant *text* blocks and drop thinking / tool_use / tool_result
// — the same approach the WeChat path uses to sidestep the thinking-signature problem.
// Returns the most-recent turns within a char budget so we preserve as much recent
// context as fits without blowing the context window.
function extractSessionTextHistory(id, charBudget = 16000) {
  const file = findSessionFile(id);
  if (!file) return [];
  let lines;
  try { lines = readFileSync(file, "utf8").split("\n"); } catch { return []; }
  const turns = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "user" && o.type !== "assistant") continue;
    const m = o.message;
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    let text = "";
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.filter(b => b && b.type === "text").map(b => b.text).join("");
    }
    text = text.trim();
    if (text) turns.push({ role: m.role, text });
  }
  // Walk backwards keeping the most recent turns until we hit the budget.
  const kept = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    used += turns[i].text.length;
    if (used > charBudget && kept.length > 0) break;
    kept.unshift(turns[i]);
  }
  return kept;
}

// ── Profiles (账号配置) ────────────────────────────────────
function genProfileId() {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeProfile(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const provider = typeof p.provider === "string" && p.provider.trim() ? p.provider.trim() : "claude";
  const preset = PROVIDER_PRESETS[provider] ?? {};
  // Legacy field migration: old model/fastModel → new three-tier fields
  const legacyModel     = typeof p.model     === "string" ? p.model.trim()     : "";
  const legacyFastModel = typeof p.fastModel === "string" ? p.fastModel.trim() : "";
  const str = (v) => typeof v === "string" && v.trim() ? v.trim() : "";
  return {
    id:          str(p.id)   || genProfileId(),
    // Codex 是实现通道名，用户登录和购买的是 ChatGPT 会员；统一用用户能识别的名称。
    name:        provider === "codex" ? normalizeCodexProfileName(p.name) : (str(p.name) || provider),
    provider,
    apiKey:      typeof p.apiKey === "string" ? p.apiKey.trim() : "",
    opusModel:   str(p.opusModel)   || legacyModel          || preset.opusModel   || "",
    sonnetModel: str(p.sonnetModel) || legacyModel          || preset.sonnetModel || "",
    haikuModel:  str(p.haikuModel)  || legacyFastModel || legacyModel || preset.haikuModel  || "",
    baseUrl:     str(p.baseUrl)     || preset.baseUrl || "",
    goodAt:      str(p.goodAt)      || PROVIDER_GOOD_AT[provider] || PROVIDER_GOOD_AT.custom,
    ...(p.hidden === true ? { hidden: true } : {}),
  };
}

function isProfileReadyForFallback(p) {
  if (!p || p.hidden) return false;
  if (p.provider === "antigravity") return isAgyAuthAvailable();
  if (p.provider === "codex") return isCodexAuthAvailable();
  if (p.provider === "claude") {
    const dir = claudeAccountConfigDir(p, CLAUDE_ACCOUNTS_DIR) || mainClaudeConfigDir();
    return Boolean(dir) && hasLocalClaudeCredentials(dir) === true;
  }
  return Boolean(p.apiKey);
}

function pickFallbackActiveProfileId(profiles) {
  const visible = profiles.filter(p => !p.hidden);
  const ready = visible.find(isProfileReadyForFallback);
  if (ready) return ready.id;
  return visible[0]?.id ?? profiles[0]?.id ?? PRIMARY_CLAUDE_PROFILE_ID;
}

/** 从旧格式迁移到新 profiles 格式 */
function migrateOldFormat(old) {
  const profiles = [];
  // Claude 始终存在
  profiles.push({ id: "p_claude", name: "Claude 会员", provider: "claude", apiKey: "", opusModel: "", sonnetModel: "", haikuModel: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.claude });

  // 迁移 DeepSeek keys
  const dsKeys = Array.isArray(old.deepseek?.keys) ? old.deepseek.keys : [];
  if (old.deepseek?.apiKey && !dsKeys.some(k => k.apiKey === old.deepseek.apiKey)) {
    dsKeys.unshift({ id: "deepseek-default", name: "默认", apiKey: old.deepseek.apiKey });
  }
  for (const key of dsKeys) {
    if (key.apiKey) {
      const legacyModel     = old.deepseek?.model     || PROVIDER_PRESETS.deepseek.sonnetModel;
      const legacyFastModel = old.deepseek?.flashModel || old.deepseek?.fastModel || PROVIDER_PRESETS.deepseek.haikuModel;
      profiles.push({
        id: key.id || genProfileId(),
        name: key.name || "DeepSeek",
        provider: "deepseek",
        apiKey: key.apiKey,
        opusModel:   legacyModel,
        sonnetModel: legacyModel,
        haikuModel:  legacyFastModel,
        baseUrl: PROVIDER_PRESETS.deepseek.baseUrl,
        goodAt: PROVIDER_GOOD_AT.deepseek,
      });
    }
  }

  // 迁移 OpenRouter key
  if (old.openrouter?.apiKey) {
    profiles.push({
      id: genProfileId(),
      name: "OpenRouter",
      provider: "openrouter",
      apiKey: old.openrouter.apiKey,
      opusModel:   old.openrouter.opusModel   || PROVIDER_PRESETS.openrouter.opusModel,
      sonnetModel: old.openrouter.sonnetModel || PROVIDER_PRESETS.openrouter.sonnetModel,
      haikuModel:  old.openrouter.haikuModel  || PROVIDER_PRESETS.openrouter.haikuModel,
      baseUrl: PROVIDER_PRESETS.openrouter.baseUrl,
      goodAt: PROVIDER_GOOD_AT.openrouter,
    });
  }

  if (isCodexAuthAvailable()) {
    profiles.push({ id: "p_codex", name: CODEX_PROFILE_NAME, provider: "codex", apiKey: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.codex, ...codexDefaultModels() });
  }
  if (isAgyAuthAvailable()) {
    profiles.push({ id: "p_agy", name: "Gemini（Antigravity）", provider: "antigravity", apiKey: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.antigravity, ...agyDefaultModels() });
  }
  let activeProfileId = pickFallbackActiveProfileId(profiles);
  if (old.provider === "deepseek") {
    const match = profiles.find(p => p.provider === "deepseek" &&
      (old.deepseek?.selectedKeyId ? p.id === old.deepseek.selectedKeyId : true));
    if (match) activeProfileId = match.id;
  } else if (old.provider === "openrouter") {
    const match = profiles.find(p => p.provider === "openrouter");
    if (match) activeProfileId = match.id;
  }
  return { activeProfileId, profiles };
}

function normalizeProfiles(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  // 旧格式没有 profiles 数组 → 迁移
  if (!Array.isArray(data.profiles)) return migrateOldFormat(data);

  const profiles = data.profiles.map(normalizeProfile).filter(p =>
    isSubscriptionProvider(p.provider) || p.apiKey
  );
  // 主号（默认配置目录那个）始终在；额外加的 Claude 会员账号不能顶替它
  if (!profiles.some(p => p.id === PRIMARY_CLAUDE_PROFILE_ID)) {
    profiles.unshift({ id: PRIMARY_CLAUDE_PROFILE_ID, name: "Claude 会员", provider: "claude", apiKey: "", opusModel: "", sonnetModel: "", haikuModel: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.claude });
  }
  // 注入或同步 Codex 会员 profile（强制覆盖模型字段，防止旧数据残留）
  const existingCodex = profiles.find(p => p.provider === "codex");
  if (isCodexAuthAvailable()) {
    if (existingCodex) {
      Object.assign(existingCodex, codexDefaultModels());
    } else {
      profiles.push({ id: "p_codex", name: CODEX_PROFILE_NAME, provider: "codex", apiKey: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.codex, ...codexDefaultModels() });
    }
  }
  // Antigravity 同理：装了并登录过就注入，模型字段同样强制对齐
  const existingAgy = profiles.find(p => p.provider === "antigravity");
  if (isAgyAuthAvailable()) {
    if (existingAgy) {
      Object.assign(existingAgy, agyDefaultModels());
    } else {
      profiles.push({ id: "p_agy", name: "Gemini（Antigravity）", provider: "antigravity", apiKey: "", baseUrl: "", goodAt: PROVIDER_GOOD_AT.antigravity, ...agyDefaultModels() });
    }
  }
  const currentActive = typeof data.activeProfileId === "string"
    ? profiles.find(p => p.id === data.activeProfileId)
    : null;
  const activeProfileId = currentActive && !currentActive.hidden
    ? currentActive.id
    : pickFallbackActiveProfileId(profiles);
  return { activeProfileId, profiles };
}

function readProfiles() {
  try {
    if (existsSync(AUTH_PROFILE_FILE)) {
      return normalizeProfiles(JSON.parse(readFileSync(AUTH_PROFILE_FILE, "utf8")));
    }
  } catch { }
  return normalizeProfiles(null);
}

function writeProfiles(data) {
  writeFileSync(AUTH_PROFILE_FILE, JSON.stringify(data, null, 2), "utf8");
  try { chmodSync(AUTH_PROFILE_FILE, 0o600); } catch { }
}

function maskSecret(secret) {
  if (!secret) return "";
  if (secret.length <= 10) return "已保存";
  return `${secret.slice(0, 5)}…${secret.slice(-4)}`;
}

function toPublicProfiles(data = readProfiles()) {
  return {
    activeProfileId: data.activeProfileId,
    profiles: data.profiles.map(p => ({
      id:           p.id,
      name:         p.name,
      provider:     p.provider,
      maskedApiKey: maskSecret(p.apiKey),
      opusModel:   p.opusModel,
      sonnetModel: p.sonnetModel,
      haikuModel:  p.haikuModel,
      goodAt:      p.goodAt,
      ...(p.hidden ? { hidden: true } : {}),
      // 仅 custom provider 暴露 baseUrl（内置厂商不需要显示）
      ...(p.provider === "custom" ? { baseUrl: p.baseUrl } : {}),
    })),
  };
}

function getActiveProfile(data = readProfiles()) {
  const active = data.profiles.find(p => p.id === data.activeProfileId && !p.hidden);
  return active ?? data.profiles.find(p => !p.hidden) ?? data.profiles[0] ?? null;
}

/**
 * Claude 会员账号靠配置目录区分：主号不动（默认目录，或用户自己设的 CLAUDE_CONFIG_DIR），
 * 额外账号指到它自己的目录，起进程前先把技能、插件、设置这些跟主号对齐。
 */
function withClaudeAccountEnv(env, profile) {
  const dir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
  if (!dir) return env;
  const report = prepareClaudeAccountDir(dir);
  if (report.errors.length) console.warn(`[claude-account] ${profile.id} 共用配置没有全部就位：${report.errors.join("; ")}`);
  env.CLAUDE_CONFIG_DIR = dir;
  // 长期 token 的优先级比 /login 的凭证高，挂着它的话这个号登了也白登
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

// overrideProfile：跨厂商派发时传入目标 profile，为它单独构造一套 env，
// 不受 activeProfileId 影响（见 _buildDispatchMcpServer）。不传则沿用当前激活的。
export function buildAgentEnv(profileData, effort, requestedModel, overrideProfile = null) {
  const env = { ...process.env };
  for (const key of CLAUDE_COMPAT_ENV_KEYS) delete env[key];

  // 持久 Query 的前台轮靠 system/session_state_changed state=idle 结束（见
  // handlePersistentClaudeEvent）。该事件自 SDK 0.2.83 起改为 opt-in，不开启就
  // 永远不发，回合无法结束、后续消息会一直排队。必须在下面按 provider 提前
  // return 之前设置，否则对 Claude 会员账号不生效。
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";

  const active = overrideProfile || getActiveProfile(profileData);
  Object.assign(env, agentProviderCompatibilityEnv(active));
  if (!active || active.provider === "claude") return withClaudeAccountEnv(env, active);
  if (!active.apiKey) return env;
  // anthropic provider uses the default Anthropic base URL — no baseUrl required
  if (!active.baseUrl && active.provider !== "anthropic") return env;

  const opusM   = active.opusModel   || "";
  const sonnetM = active.sonnetModel || opusM;
  const haikuM  = active.haikuModel  || sonnetM;
  // requestedModel = 用户在顶部下拉手动选择的模型，作为当前对话的主模型
  const conversationModel = requestedModel || sonnetM || opusM;

  if (active.provider === "anthropic") {
    // Direct Anthropic API key — standard ANTHROPIC_API_KEY, no base URL override
    env.ANTHROPIC_API_KEY = active.apiKey;
  } else {
    // Third-party providers (DeepSeek / OpenRouter / custom) use bearer token + custom base URL
    env.ANTHROPIC_API_KEY    = "";
    env.ANTHROPIC_BASE_URL   = active.baseUrl;
    env.ANTHROPIC_AUTH_TOKEN = active.apiKey;
  }

  env.ANTHROPIC_MODEL                = conversationModel;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL   = opusM   || conversationModel;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnetM || conversationModel;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL  = haikuM  || conversationModel;  // ← haiku 用快速模型
  env.CLAUDE_CODE_SUBAGENT_MODEL     = haikuM  || conversationModel;  // ← subagent 用快速模型
  // DeepSeek 成本低，默认给满；其余保守用 medium
  env.CLAUDE_CODE_EFFORT_LEVEL = (active.provider === "deepseek") ? (effort || "max") : (effort || "medium");
  if (active.provider === "openrouter") env.CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK = "1";

  return env;
}

// ── Server-side history ────────────────────────────────────
function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeUsageResetAt(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const millis = value < 10_000_000_000 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && String(value).trim() !== "") {
    const millis = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    return new Date(millis).toISOString();
  }
  return value;
}

function normalizeUsageWindow(raw) {
  if (!raw || typeof raw !== "object") return null;
  const utilizationRaw = raw.utilization ?? raw.percent ?? raw.used_percent;
  const utilizationNum = typeof utilizationRaw === "number" ? utilizationRaw : Number(utilizationRaw);
  const usedPercent = clampPercent(utilizationNum <= 1 ? utilizationNum * 100 : utilizationNum);
  const windowSecondsRaw = raw.limit_window_seconds ?? raw.window_seconds ?? raw.windowSeconds;
  const windowSecondsNum = typeof windowSecondsRaw === "number" ? windowSecondsRaw : Number(windowSecondsRaw);
  return {
    usedPercent,
    remainingPercent: usedPercent == null ? null : clampPercent(100 - usedPercent),
    resetAt: normalizeUsageResetAt(raw.resets_at ?? raw.resetsAt ?? raw.reset_at ?? null),
    windowSeconds: Number.isFinite(windowSecondsNum) && windowSecondsNum > 0
      ? Math.round(windowSecondsNum)
      : null,
  };
}

function normalizeCodexUsageWindows(rateLimit) {
  const primary = normalizeUsageWindow(rateLimit?.primary_window);
  const secondary = normalizeUsageWindow(rateLimit?.secondary_window);
  const windows = [primary, secondary].filter(Boolean);
  const hasDurationMetadata = windows.some(win => win.windowSeconds != null);

  // Older responses did not expose window length. Keep the original positional
  // mapping in that case, but prefer semantic duration whenever it is available.
  if (!hasDurationMetadata) return { fiveHour: primary, week: secondary };

  const fiveHour = windows.find(win => win.windowSeconds != null && win.windowSeconds <= 8 * 60 * 60)
    ?? (primary?.windowSeconds == null ? primary : null);
  const week = windows.find(win => (
    win.windowSeconds != null
    && win.windowSeconds >= 5 * 24 * 60 * 60
    && win.windowSeconds <= 9 * 24 * 60 * 60
  )) ?? (secondary?.windowSeconds == null ? secondary : null);

  return { fiveHour, week };
}

// `claude auth status` 是查登录状态唯一靠谱的办法：凭证可能在系统钥匙串里而不是文件里。
// 额外账号带着它自己的配置目录去问，问到的才是那个号。
function queryClaudeAuthStatus(profile) {
  const accountDir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
  if (accountDir && hasLocalClaudeCredentials(accountDir) === false) {
    return Promise.resolve(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false, authMethod: "none" })));
  }
  return new Promise((resolveStatus) => {
    let stdout = "";
    let stderr = "";
    // Guard against double-resolve: both "error" and "close" fire when spawn fails.
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolveStatus(value);
    };
    let proc;
    try {
      const claudeBin = findClaudeBinary();
      const baseEnv = { ...buildAgentEnv({ activeProfileId: profile.id, profiles: [profile] }), NO_COLOR: "1" };
      const env = claudeBin ? withPrependedPath(baseEnv, dirname(claudeBin)) : baseEnv;
      proc = spawn(claudeBin || "claude", ["auth", "status"], {
        timeout: 6000,
        windowsHide: true,
        env,
      });
    } catch {
      settle({ authenticated: false, email: null, subscriptionType: null, detail: "claude CLI not found" });
      return;
    }
    proc.stdout?.on("data", d => { stdout += d; });
    proc.stderr?.on("data", d => { stderr += d; });
    proc.on("error", () => settle({ authenticated: false, email: null, subscriptionType: null, detail: "claude CLI not found" }));
    proc.on("close", () => settle(parseClaudeAuthStatus(stdout, stderr)));
  });
}

async function getClaudeSubscriptionLimits(profile = { id: PRIMARY_CLAUDE_PROFILE_ID, provider: "claude" }) {
  // 主号也跳过明确未登录的情况，环境变量登录和 macOS 钥匙串仍由 SDK 检查。
  const accountDir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
  const hasEnvCredential = !accountDir && Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN);
  if (!hasEnvCredential && hasLocalClaudeCredentials(accountDir || mainClaudeConfigDir()) === false) {
    return {
      provider: "claude",
      status: "unauthenticated",
      authenticated: false,
      available: false,
      updatedAt: new Date().toISOString(),
    };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), USAGE_LIMIT_QUERY_TIMEOUT_MS);
  let usageQuery = null;
  try {
    async function* emptyPrompt() {}
    usageQuery = query({
      prompt: emptyPrompt(),
      options: {
        cwd: DEFAULT_CWD,
        abortController: controller,
        env: buildAgentEnv({ activeProfileId: profile.id, profiles: [profile] }),
      },
    });
    const usage = await usageQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET();
    const rateLimits = usage?.rate_limits ?? null;
    return {
      provider: "claude",
      status: usage?.rate_limits_available && rateLimits ? "ok" : "unavailable",
      authenticated: true,
      available: usage?.rate_limits_available === true && !!rateLimits,
      subscriptionType: usage?.subscription_type ?? null,
      fiveHour: normalizeUsageWindow(rateLimits?.five_hour),
      week: normalizeUsageWindow(rateLimits?.seven_day),
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      provider: "claude",
      status: controller.signal.aborted ? "timeout" : "error",
      authenticated: false,
      available: false,
      message: controller.signal.aborted ? "Claude usage query timed out" : String(err?.message || err),
      updatedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timeout);
    try { usageQuery?.close?.(); } catch { }
    try { controller.abort(); } catch { }
  }
}

function readCodexSubscriptionAuth() {
  const authFile = join(homedir(), ".codex", "auth.json");
  if (!existsSync(authFile)) {
    return { ok: false, status: "unauthenticated", message: "Codex is not logged in" };
  }
  try {
    const auth = JSON.parse(readFileSync(authFile, "utf8"));
    if (auth.auth_mode && auth.auth_mode !== "chatgpt") {
      return { ok: false, status: "unavailable", message: "Codex is not using ChatGPT OAuth auth" };
    }
    const accessToken = auth.tokens?.access_token;
    if (!accessToken) {
      return { ok: false, status: "unauthenticated", message: "Codex OAuth access_token is missing" };
    }
    return { ok: true, accessToken, accountId: auth.tokens?.account_id ?? null };
  } catch (err) {
    return { ok: false, status: "error", message: `Failed to parse Codex auth.json: ${String(err?.message || err)}` };
  }
}

async function queryCodexSubscriptionLimits() {
  const auth = readCodexSubscriptionAuth();
  if (!auth.ok) {
    return {
      provider: "codex",
      status: auth.status,
      authenticated: false,
      available: false,
      message: auth.message,
      updatedAt: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), USAGE_LIMIT_QUERY_TIMEOUT_MS);
  try {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "User-Agent": "codex-cli",
      Accept: "application/json",
    };
    if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;

    /* 走 fetchMaybeViaProxy 而不是裸 fetch：chatgpt.com 在很多网络环境下要靠
       代理才通，而 Node 22 的 fetch 默认不读 HTTP_PROXY，卡满 10 秒连接超时后
       报一句没头没尾的 "fetch failed"，面板上就永远是取不到额度。
       没配代理时它就是原生 fetch，行为不变。 */
    const resp = await fetchMaybeViaProxy("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      signal: controller.signal,
    });

    if (resp.status === 401 || resp.status === 403) {
      return {
        provider: "codex",
        status: "expired",
        authenticated: true,
        available: false,
        message: `Codex OAuth expired or unauthorized (HTTP ${resp.status})`,
        updatedAt: new Date().toISOString(),
      };
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      return {
        provider: "codex",
        status: "error",
        authenticated: true,
        available: false,
        message: `Codex usage query failed (HTTP ${resp.status}): ${text.slice(0, 300)}`,
        updatedAt: new Date().toISOString(),
      };
    }

    const body = await resp.json();
    const rateLimit = body?.rate_limit ?? null;
    const windows = normalizeCodexUsageWindows(rateLimit);
    return {
      provider: "codex",
      status: rateLimit ? "ok" : "unavailable",
      authenticated: true,
      available: !!rateLimit,
      planType: body?.plan_type ?? null,
      fiveHour: windows.fiveHour,
      week: windows.week,
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      provider: "codex",
      status: controller.signal.aborted ? "timeout" : "error",
      authenticated: true,
      available: false,
      message: controller.signal.aborted ? "Codex usage query timed out" : String(err?.message || err),
      updatedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timeout);
  }
}

/* ── Antigravity 模型目录 ──────────────────────────────────
   模型清单和每个模型认哪些档位，来源是 `agy models`（解析见 providers/
   antigravity.js）。这条命令要起进程走一遍登录，实测 7 秒，挡在启动或第一次
   发消息前面都不合适，所以走「磁盘缓存 + 后台刷新」：

     启动   读缓存 → 立刻有目录，界面不用等
     之后   过期就在后台刷一次，刷到新的写回缓存，下次启动就是新的
     失败   （没登录 / 超时 / 输出格式变了）保留上一份，宁可旧也别让菜单空掉

   这一套是为了「模型升级不用改代码」：新模型上线后第一次刷新就带回来了，菜单、
   档位表、三档默认值、账号卡片一起变新。provider 里那张兜底表只在从没查成功过
   时用得上。 */
const AGY_MODELS_CACHE_FILE = join(DATA_DIR, "agy-models.json");
const AGY_MODELS_QUERY_TIMEOUT_MS = 45_000;
/* agy 的清单是服务端下发的，不跟 CLI 版本走：2026-11-05 那次，早上 7 点查到的还是旧
   清单，上午就全换了。查一次只是后台 7 秒，一小时一次不贵，有人看菜单时才会查。
   真赶上下线了还有 explainAgyFailure 触发的强制刷新兜底。 */
const AGY_MODELS_TTL_MS = 60 * 60_000;

let _agyModelsFetchedAt = 0;
let _agyModelsPending = null;

try {
  if (existsSync(AGY_MODELS_CACHE_FILE)) {
    const cached = JSON.parse(readFileSync(AGY_MODELS_CACHE_FILE, "utf8"));
    if (agyProvider.isCachedCatalogUsable(cached?.fetchedAt) && agyProvider.setCatalog(cached?.models)) {
      _agyModelsFetchedAt = Date.parse(cached.fetchedAt);
    }
  }
} catch { }

function runAgyModelsQuery() {
  return new Promise((resolve) => {
    const bin = findAgyBinary();
    if (!bin) { resolve(null); return; }

    let proc;
    try {
      proc = spawnWithHiddenConsole(bin, ["models"], {
        cwd: DEFAULT_CWD,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
      });
    } catch { resolve(null); return; }

    let stdout = "";
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => { killProcessTree(proc); finish(null); }, AGY_MODELS_QUERY_TIMEOUT_MS);

    proc.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
    proc.stderr?.on("data", () => { });   // "Fetching available models..." 之类，不用管
    proc.on("error", () => finish(null));
    proc.on("close", () => finish(agyProvider.parseModelsList(stdout)));
  });
}

/** 刷新模型目录。永远不抛，查失败就留着旧的；返回是否真的换了一份。 */
function refreshAgyModelCatalog({ force = false } = {}) {
  if (_agyModelsPending) return _agyModelsPending;
  const fresh = agyProvider.hasLiveCatalog() && Date.now() - _agyModelsFetchedAt < AGY_MODELS_TTL_MS;
  if (!force && fresh) return Promise.resolve(false);

  _agyModelsPending = runAgyModelsQuery()
    .then((models) => {
      if (!models || !agyProvider.setCatalog(models)) {
        console.log("[agy] 没查到模型清单（网络或登录问题），先用手上的，前端会再问");
        return false;
      }
      _agyModelsFetchedAt = Date.now();
      try {
        writeFileSync(
          AGY_MODELS_CACHE_FILE,
          JSON.stringify({ fetchedAt: new Date().toISOString(), models }, null, 2),
          "utf8",
        );
      } catch { }
      return true;
    })
    .catch(() => false)
    .finally(() => { _agyModelsPending = null; });
  return _agyModelsPending;
}

/* Antigravity 的用量走 `agy -p "/usage" --output-format json`。这是 CLI 自己的
   只读快捷路径：不起 agent 轮次、不花额度、不留会话（官方 changelog 明说）。
   之所以不像另外两家那样直接打 HTTP，是因为 v1internal:retrieveUserQuota* 认
   Antigravity 客户端标识，拿账号 token 裸调会 403 SUBSCRIPTION_REQUIRED。

   代价是它得起一个进程、重新走一遍登录和 loadCodeAssist，实测 9~23 秒——比
   另外两家慢。额度接口同时启动三家的查询，Gemini 在后台刷新，响应返回时读取
   当时的缓存。缓存为空时，设置页会继续轮询第一份结果。 */
const AGY_USAGE_QUERY_TIMEOUT_MS = 45_000;
const AGY_USAGE_TTL_MS = 4 * 60_000;

let _agyUsageCache = null;      // 上一次查出来的结果（含失败态）
let _agyUsageFetchedAt = 0;
let _agyUsagePending = null;    // 正在跑的那次查询，用来防止并发重复起进程

function runAgyUsageQuery() {
  return new Promise((resolve) => {
    const bin = findAgyBinary();
    const finish = (result) => resolve({ provider: "antigravity", updatedAt: new Date().toISOString(), ...result });
    if (!bin) {
      finish({ status: "unauthenticated", authenticated: false, available: false, message: "没有找到 Antigravity CLI（agy）" });
      return;
    }

    let proc;
    try {
      proc = spawnWithHiddenConsole(bin, ["-p", "/usage", "--output-format", "json"], {
        cwd: DEFAULT_CWD,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
      });
    } catch (err) {
      finish({ status: "error", authenticated: false, available: false, message: `启动 agy 失败：${String(err?.message || err)}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(proc);
      finish({ status: "timeout", authenticated: true, available: false, message: "Antigravity 用量查询超时" });
    }, AGY_USAGE_QUERY_TIMEOUT_MS);

    proc.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
    proc.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish({ status: "error", authenticated: false, available: false, message: String(err?.message || err) });
    });
    proc.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const groups = agyProvider.parseUsage(stdout);
      if (!groups) {
        finish({
          status: "unavailable",
          authenticated: agyProvider.isAuthAvailable(),
          available: false,
          message: (stderr.trim() || stdout.trim() || "agy 没有返回可解析的用量").slice(0, 300),
        });
        return;
      }
      finish({ status: "ok", authenticated: true, available: true, groups });
    });
  });
}

/** Antigravity 用量缓存过期时，在后台刷新一次。 */
function refreshAntigravityUsageLimits() {
  const fresh = _agyUsageCache && Date.now() - _agyUsageFetchedAt < AGY_USAGE_TTL_MS;
  if (!fresh && !_agyUsagePending) {
    _agyUsagePending = runAgyUsageQuery()
      .then((result) => {
        // 一次超时/报错不该把上一份还有效的数字擦掉，界面上留着旧值比空着有用
        if (result.available || !_agyUsageCache?.available) _agyUsageCache = result;
        _agyUsageFetchedAt = Date.now();
      })
      .catch(() => { _agyUsageFetchedAt = Date.now(); })
      .finally(() => { _agyUsagePending = null; });
  }
}

const CUSTOM_HISTORY_FILE = Boolean(process.env.CLAUDE_CHAT_HISTORY_FILE);
const HISTORY_FILE = process.env.CLAUDE_CHAT_HISTORY_FILE || join(DATA_DIR, "history.json");
const LEGACY_HISTORY_FILE_RE = /^history-\d+\.json$/;
const HISTORY_MIGRATION_MARKER = join(DATA_DIR, ".history-port-migration-v2");
/* 这个上限原本是 100，理由是所有会话挤在一个 history.json 里、每次落盘全量重写，
   条数一多写盘就顶不住。改成每会话一个分片之后那个理由没了：flush 只碰这一轮
   变过的会话，开销跟总数无关。

   没写成无上限，是因为启动时 load() 要把全部分片读进内存——实测 144 个会话
   （63MB）耗时 1.1 秒、堆增长 117MB，这条是随总数线性涨的。1000 留出很多年的
   余量，同时保证启动时间有界。真到了那一天，该做的是列表只读 meta、消息按需
   加载，而不是把这个数字继续往上调。 */
const MAX_SERVER_HISTORY = 1000;
// 会话分片目录跟着 HISTORY_FILE 走，这样测试用 CLAUDE_CHAT_HISTORY_FILE
// 指到临时目录时，分片也一起被隔离掉。
const HISTORY_DIR = join(dirname(HISTORY_FILE), "conversations");

export function resolveAllowedCwd(requestedCwd) {
  const cwd = typeof requestedCwd === "string" && requestedCwd.trim()
    ? resolve(requestedCwd)
    : DEFAULT_CWD;
  const rel = relative(DEFAULT_CWD, cwd);
  if (rel.startsWith("..") || isAbsolute(rel)) return DEFAULT_CWD;
  return cwd;
}

function resolvePublicFile(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  const normalized = decoded.replace(/^\/+/, "");
  const filePath = resolve(__dirname, "public", normalized);
  const publicRoot = resolve(__dirname, "public");
  const rel = relative(publicRoot, filePath);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return filePath;
}

function readHistoryFile(filePath) {
  try {
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch { }
  return [];
}

function historyMessageCount(item) {
  return Array.isArray(item?.messages) ? item.messages.length : 0;
}

function historyTime(item) {
  const value = Date.parse(item?.date ?? "");
  return Number.isFinite(value) ? value : 0;
}

function isHistoryItem(item) {
  return item && typeof item === "object" && typeof item.id === "string" && item.id.trim();
}

function shouldReplaceHistoryItem(current, next) {
  if (!current) return true;
  const currentMessages = historyMessageCount(current);
  const nextMessages = historyMessageCount(next);
  if (nextMessages !== currentMessages) return nextMessages > currentMessages;
  return historyTime(next) >= historyTime(current);
}

function mergeHistoryRecords(...groups) {
  const byId = new Map();
  for (const group of groups) {
    for (const item of group) {
      if (!isHistoryItem(item)) continue;
      const current = byId.get(item.id);
      if (shouldReplaceHistoryItem(current, item)) byId.set(item.id, item);
    }
  }
  return [...byId.values()]
    .sort((a, b) => historyTime(b) - historyTime(a));
}

function replaceJsonFile(filePath, value, space) {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, space), "utf8");
  renameSync(tmp, filePath);
}

function writeJsonFile(filePath, value) {
  try { replaceJsonFile(filePath, value); } catch { }
}

function migrateLegacyHistoryFiles() {
  if (CUSTOM_HISTORY_FILE) return;

  const canonical = readHistoryFile(HISTORY_FILE);
  const legacyGroups = [];
  const sourceFiles = [];

  try {
    for (const name of readdirSync(DATA_DIR).sort()) {
      if (!LEGACY_HISTORY_FILE_RE.test(name)) continue;
      const filePath = join(DATA_DIR, name);
      const records = readHistoryFile(filePath);
      if (records.length === 0) continue;
      legacyGroups.push(records);
      sourceFiles.push(name);
    }
  } catch { }

  if (legacyGroups.length === 0) {
    if (!existsSync(HISTORY_FILE)) writeJsonFile(HISTORY_FILE, []);
    return;
  }

  const merged = mergeHistoryRecords(canonical, ...legacyGroups);
  writeJsonFile(HISTORY_FILE, merged);
  writeJsonFile(HISTORY_MIGRATION_MARKER, {
    migratedAt: new Date().toISOString(),
    sourceFiles,
    conversations: merged.length,
  });
}

migrateLegacyHistoryFiles();

// 历史从「一个 history.json 装全部」改成「每会话一个分片日志」。
// 迁移只在分片目录还空着时做一次，做完把 history.json 改名留底。
const shardStore = createHistoryStore({ dir: HISTORY_DIR });
if (shardStore.isEmpty()) {
  const migrated = shardStore.migrateFrom(HISTORY_FILE);
  if (migrated > 0) console.log(`History migrated to per-conversation shards: ${migrated} conversation(s)`);
} else {
  // migrateLegacyHistoryFiles() 每次启动都会把 history-<PORT>.json 残留重新
  // 合并成一份 history.json。分片建立之后就没人读那份了，所以这里再捞一次：
  // 只补分片没见过的会话，已有的不动。
  const merged = shardStore.mergeFrom(HISTORY_FILE);
  if (merged > 0) console.log(`History shards picked up ${merged} conversation(s) from legacy file`);
}

/* 分片按时间倒序读回；内存里仍只留最近 MAX_SERVER_HISTORY 条，跟改造前一致。
   差别在于超出的那些分片留在磁盘上不动——以前它们会被写回 history.json 时
   顺手抹掉，现在只是不进内存。要真正删除，得用户点删除。 */
let historyStore = shardStore.load().slice(0, MAX_SERVER_HISTORY);
const SUBTASK_SERVER_BOOT_ID = crypto.randomUUID();
// Reject late saves from a window that still held a deleted conversation.
const deletedHistoryConversationIds = new Set();
let historyFlushTimer = null;
let historyDirty = false;
/* 这一轮被碰过的会话 id。所有改历史的路径都要先经过 ensureHistoryConversation
   或 upsertHistoryConversation 拿到会话对象，在那两处标记即可覆盖全部写入。
   宁可多标（多写一个会话没代价），不能漏标。 */
const dirtyConversationIds = new Set();

function flushHistoryNow() {
  if (historyFlushTimer) {
    clearTimeout(historyFlushTimer);
    historyFlushTimer = null;
  }
  if (!historyDirty) return;
  historyDirty = false;
  /* 只把这一轮碰过的会话交给 store。
     saveAll 要判断「哪条消息变了」，就得把传进去的每条消息序列化一遍再算哈希——
     实测 144 个会话跑一次 345ms，而流式回答时真正在变的只有一个，其余全是白算。
     flush 是 500ms debounce 且全程同步，白算会直接卡住事件循环拖慢输出。

     另外绝不按「内存里没有」去删文件：内存那份被 MAX_SERVER_HISTORY 截断过，
     不是磁盘该有的全集。删除只认一个来源——用户点删除（DELETE /api/history/:id）。 */
  if (dirtyConversationIds.size === 0) return;
  const touched = historyStore.filter(conv => conv?.id && dirtyConversationIds.has(conv.id));
  dirtyConversationIds.clear();
  shardStore.saveAll(touched);
}

/* 退出前兜底全量落盘：常规 flush 只写标记过的会话，万一哪条改动路径漏了标记，
   这里是最后一道防线。慢一点无所谓，一个进程只跑一次。 */
function flushHistoryOnExit() {
  clearTimeout(historyFlushTimer);
  historyFlushTimer = null;
  historyDirty = false;
  dirtyConversationIds.clear();
  shardStore.saveAll(historyStore);
}

function scheduleHistoryFlush(delayMs = 500) {
  historyDirty = true;
  if (historyFlushTimer) return;
  historyFlushTimer = setTimeout(flushHistoryNow, delayMs);
}

function readHistory() {
  return historyStore;
}

function writeHistory(arr, options = {}) {
  historyStore = Array.isArray(arr) ? arr : [];
  historyDirty = true;
  if (options.defer) scheduleHistoryFlush(options.delayMs);
  else flushHistoryNow();
}

process.on("beforeExit", flushHistoryOnExit);
process.on("exit", killAllCliProcesses);
process.on("SIGINT", () => {
  flushHistoryOnExit();
  killAllCliProcesses();
  process.exit(130);
});
process.on("SIGTERM", () => {
  flushHistoryOnExit();
  killAllCliProcesses();
  process.exit(143);
});

function cloneHistoryJson(value) {
  if (value == null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function normalizeHistoryId(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw && /^[A-Za-z0-9_-]{4,128}$/.test(raw)
    ? raw
    : `srv_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * 和 normalizeHistoryId 的区别：这个在拿不到合法 id 时返回 null，不会凭空造一个。
 * 用在「按 id 查找/清除已有数据」的场合——那里造出来的新 id 谁也匹配不上，
 * 会让清除操作静默地什么都没清掉。
 */
export function historyIdOrNull(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw && /^[A-Za-z0-9_-]{4,128}$/.test(raw) ? raw : null;
}

function makeHistoryMessageId(prefix = "msg") {
  return `${prefix}_${crypto.randomUUID()}`;
}

function titleFromUserText(text) {
  const title = String(text || "").replace(/[\n\r]+/g, " ").trim().slice(0, 60);
  return title || "新对话";
}

function countAssistantBlocks(messages) {
  return (messages || [])
    .filter(m => m?.role === "assistant")
    .reduce((sum, m) => sum + (Array.isArray(m.blocks) ? m.blocks.length : 0), 0);
}

function countTextChars(messages) {
  return (messages || []).reduce((sum, m) => sum + String(m?.text || "").length, 0);
}

function historyMessagesScore(messages) {
  if (!Array.isArray(messages)) {
    return { total: 0, assistants: 0, assistantBlocks: 0, textChars: 0 };
  }
  return {
    total: messages.length,
    assistants: messages.filter(m => m?.role === "assistant").length,
    assistantBlocks: countAssistantBlocks(messages),
    textChars: countTextChars(messages),
  };
}

function shouldAcceptIncomingMessages(currentMessages, incomingMessages) {
  if (!Array.isArray(incomingMessages)) return false;
  if (!Array.isArray(currentMessages) || currentMessages.length === 0) return true;
  const current = historyMessagesScore(currentMessages);
  const incoming = historyMessagesScore(incomingMessages);
  if (incoming.assistants < current.assistants) return false;
  if (incoming.assistants === current.assistants && incoming.total < current.total) return false;
  if (incoming.assistants === current.assistants && incoming.assistantBlocks < current.assistantBlocks) return false;
  return true;
}

function upsertHistoryConversation(conv) {
  if (!conv || typeof conv !== "object" || !conv.id) return null;
  const id = normalizeHistoryId(conv.id);
  const history = readHistory();
  const idx = history.findIndex(h => h.id === id);
  const current = idx >= 0 ? history[idx] : null;
  const next = {
    ...(current || {}),
    ...conv,
    id,
    date: conv.date || new Date().toISOString(),
  };

  // Ordinary saves may arrive after a rename, including from an older window.
  // Only the explicit title PATCH may change an existing conversation's title.
  if (current?.title) next.title = current.title;

  if (current) {
    if ("messages" in conv && shouldAcceptIncomingMessages(current.messages, conv.messages)) {
      const retryDrafts = new Map((current.messages || [])
        .filter(message => message?.role === "user" && message.retryDraft)
        .map(message => [message.id, message.retryDraft]));
      next.messages = retryDrafts.size ? conv.messages.map(message => {
        const retryDraft = message?.role === "user" && retryDrafts.get(message.id);
        return retryDraft ? { ...message, retryDraft } : message;
      }) : conv.messages;
    } else if (current.messages || "messages" in conv) {
      next.messages = current.messages;
    }
    history[idx] = next;
  } else {
    if (!Array.isArray(next.messages)) next.messages = [];
    history.unshift(next);
    if (history.length > MAX_SERVER_HISTORY) history.splice(MAX_SERVER_HISTORY);
  }

  dirtyConversationIds.add(next.id);
  writeHistory(history);
  return next;
}

function ensureHistoryConversation(id, { userText = "", sessionId: nextSessionId = null } = {}) {
  const convId = normalizeHistoryId(id);
  // 调用方拿到会话对象后就会原地改它，所以在这里标记——多标无害，漏标会丢改动
  dirtyConversationIds.add(convId);
  const history = readHistory();
  let conv = history.find(h => h.id === convId);
  if (!conv) {
    conv = {
      id: convId,
      title: titleFromUserText(userText),
      date: new Date().toISOString(),
      sessionId: nextSessionId,
      messages: [],
    };
    history.unshift(conv);
    if (history.length > MAX_SERVER_HISTORY) history.splice(MAX_SERVER_HISTORY);
  } else {
    conv.date = new Date().toISOString();
    if (nextSessionId) conv.sessionId = nextSessionId;
    if (!Array.isArray(conv.messages)) conv.messages = [];
  }
  return conv;
}

function persistHistoryDeferred() {
  writeHistory(readHistory(), { defer: true });
}

function persistHistoryImmediate() {
  writeHistory(readHistory());
}

function blockText(block) {
  return (block?.type === "text" || block?.type === "refusal") && block.text
    ? String(block.text)
    : "";
}

function textFromHistoryBlocks(blocks) {
  return (blocks || []).map(blockText).filter(Boolean).join("\n\n");
}

function assistantBlockKey(block) {
  const id = block?.id || block?.raw?.id || block?.raw?.call_id || block?.raw?.tool_use_id || block?.raw?.raw?.id;
  return id ? `${block.type || "unknown"}:${id}` : "";
}

function normalizeAssistantHistoryBlocks(content, fallbackText = "") {
  const blocks = [];
  const items = Array.isArray(content) ? content : (content ? [content] : []);
  for (const item of items) {
    if (!item) continue;
    const raw = cloneHistoryJson(item);
    if (item.type === "thinking" && item.thinking) {
      blocks.push({ type: "thinking", thinking: item.thinking, signature: item.signature ?? null, raw });
    } else if (item.type === "redacted_thinking") {
      blocks.push({ type: "redacted_thinking", data: item.data ?? null, raw });
    } else if (item.type === "text" && item.text) {
      blocks.push({ type: "text", text: item.text, citations: item.citations ?? null, raw });
    } else if (item.type === "refusal") {
      blocks.push({ type: "refusal", text: item.refusal ?? "", raw });
    } else if (item.type === "tool_use" || item.type === "server_tool_use" || item.type === "mcp_tool_use") {
      blocks.push({
        type: item.type,
        id: item.id ?? "",
        name: item.name ?? "tool",
        serverName: item.server_name ?? item.serverName ?? null,
        input: item.input ?? {},
        raw,
      });
    } else {
      const type = item.type || "unknown";
      const block = raw && typeof raw === "object" && !Array.isArray(raw)
        ? { ...raw, type, raw }
        : { type, raw };
      blocks.push(block);
    }
  }
  if (!blocks.some(block => block.type === "text") && fallbackText) {
    blocks.push({ type: "text", text: fallbackText });
  }
  return blocks;
}

const taskHistoryTargets = new Map();
const taskHistoryTargetTimers = new Map();

function scheduleTaskHistoryTargetCleanup(taskId) {
  clearTimeout(taskHistoryTargetTimers.get(taskId));
  const timer = setTimeout(() => {
    taskHistoryTargetTimers.delete(taskId);
    taskHistoryTargets.delete(taskId);
  }, 5 * 60_000);
  timer.unref?.();
  taskHistoryTargetTimers.set(taskId, timer);
}

function beginServerConversationFromClient(msg) {
  const conversationId = normalizeHistoryId(msg.conversationId);
  const displayText = typeof msg.displayText === "string" && msg.displayText.trim()
    ? msg.displayText.trim()
    : String(msg.prompt || "").trim();
  const userMessageId = normalizeHistoryId(msg.userMessageId || makeHistoryMessageId("user"));
  // 主路径和插话都在调用前把这一轮的 deliveryContext 摆好了，路就从那儿取
  const route = session.activeForegroundDeliveryContext?.route ?? null;
  session.activeHistoryConversationId = conversationId;
  session.activeAssistantHistoryMessage = null;
  session.activeHistoryTurnOpen = true;
  session.activeHistoryTurnConversationId = conversationId;
  session.activeHistoryRoute = route;

  const conv = ensureHistoryConversation(conversationId, { userText: displayText });
  if (conversationId === STRATEGIST_CONVERSATION_ID || msg.conversationRole === "strategist") {
    conv.role = "strategist";
    if (!conv.title || conv.title === "新对话" || conv.title === "军师" || conv.title === displayText.slice(0, 60)) {
      conv.title = "Fellow";
    }
  } else if (msg.conversationRole === "worker" || msg.ticketId) {
    conv.role = "worker";
    if (msg.ticketId) conv.ticketId = String(msg.ticketId);
    if (msg.ticketTitle && (!conv.title || conv.title === "新对话")) conv.title = String(msg.ticketTitle).slice(0, 60);
  } else if (!conv.role) {
    conv.role = "normal";
  }
  if (conv.role === "worker") {
    conv.profileId = msg.profileId || null;
    conv.model = msg.model || null;
    conv.effort = msg.effort || null;
  } else if (conv.role === "strategist" && !msg[INTERNAL_AGENT_MESSAGE] && msg.profileId) {
    conv.profileId = msg.profileId;
    conv.model = msg.model || null;
    conv.effort = msg.effort || null;
  }
  const existing = conv.messages.find(m => m.id === userMessageId);
  if (existing) {
    // 同一条消息换了个模型重试：它现在是发给新的那家的
    if (route) existing.via = route;
  } else {
    conv.messages.push({
      id: userMessageId,
      role: "user",
      text: displayText,
      cost: null,
      createdAt: new Date().toISOString(),
      ...(msg.sourceChannel ? { sourceChannel: msg.sourceChannel } : {}),
      ...(route ? { via: route } : {}),
    });
  }
  conv.date = new Date().toISOString();
  persistHistoryImmediate();
  return conversationId;
}

function rememberAgyRetryDraft(msg, requestId, { conversationId, model, effort, permissionMode, profileId }) {
  const draft = msg.retryDraft;
  const composerText = typeof msg.composerText === "string" ? msg.composerText : draft?.composerText;
  if (!draft || typeof composerText !== "string" || !composerText.trim()) return;
  const conversation = readHistory().find(item => item.id === conversationId);
  const userMessage = conversation?.messages?.find(item => item?.role === "user" && item.id === requestId);
  if (!userMessage) return;

  const stringOrNull = value => typeof value === "string" ? value : null;
  const notes = Array.isArray(draft.mentionedNotes) ? draft.mentionedNotes : [];
  const quote = draft.quote;
  const images = Array.isArray(msg.images) ? msg.images : (msg.image ? [msg.image] : []);
  userMessage.retryDraft = {
    composerText,
    mentionedNotes: notes.filter(note => typeof note?.path === "string" && typeof note?.title === "string")
      .map(({ path, title }) => ({ path, title })),
    quote: typeof quote?.text === "string" ? {
      text: quote.text, section: stringOrNull(quote.section),
      prefix: stringOrNull(quote.prefix), suffix: stringOrNull(quote.suffix),
    } : null,
    noteFile: stringOrNull(draft.noteFile),
    images: images.filter(image => typeof image?.mediaType === "string" && /^image\/[\w.+-]+$/i.test(image.mediaType)
        && typeof image.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data))
      .map(({ data, mediaType }) => ({ data, mediaType })),
    model, effort, permissionMode, profileId,
  };
  dirtyConversationIds.add(conversationId);
}

function clearActiveHistoryConversation() {
  session.activeHistoryConversationId = null;
  session.activeAssistantHistoryMessage = null;
  session.activeHistoryTurnOpen = false;
  session.activeHistoryTurnConversationId = null;
  session.activeHistoryRoute = null;
  for (const timer of taskHistoryTargetTimers.values()) clearTimeout(timer);
  taskHistoryTargetTimers.clear();
  taskHistoryTargets.clear();
}

function ensureActiveAssistantHistoryMessage() {
  if (!session.activeHistoryConversationId) return null;
  const conv = ensureHistoryConversation(session.activeHistoryConversationId);
  if (
    session.activeAssistantHistoryMessage
    && conv.messages.includes(session.activeAssistantHistoryMessage)
  ) {
    return session.activeAssistantHistoryMessage;
  }
  const msg = {
    id: makeHistoryMessageId("assistant"),
    role: "assistant",
    ...(session.activeForegroundRequestId ? { requestId: session.activeForegroundRequestId } : {}),
    text: "",
    blocks: [],
    raw: [],
    events: [],
    cost: null,
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(session.activeHistoryRoute ? { via: session.activeHistoryRoute } : {}),
  };
  conv.messages.push(msg);
  conv.date = new Date().toISOString();
  session.activeAssistantHistoryMessage = msg;
  return msg;
}

function appendAssistantHistoryBlocks(blocks, rawEvent = null, { rawMessage = null } = {}) {
  if (!blocks?.length) return;
  const msg = ensureActiveAssistantHistoryMessage();
  if (!msg) return;
  if (!Array.isArray(msg.blocks)) msg.blocks = [];
  if (!Array.isArray(msg.raw)) msg.raw = [];
  if (!Array.isArray(msg.events)) msg.events = [];

  for (const block of blocks) {
    const key = assistantBlockKey(block);
    if (key) {
      const existingIdx = msg.blocks.findIndex(existing => assistantBlockKey(existing) === key);
      if (existingIdx >= 0) {
        msg.blocks[existingIdx] = block;
        continue;
      }
    }
    msg.blocks.push(block);
  }

  if (rawMessage) msg.raw.push(cloneHistoryJson(rawMessage));
  if (rawEvent) msg.events.push(cloneHistoryJson(rawEvent));
  msg.text = textFromHistoryBlocks(msg.blocks);
  msg.updatedAt = new Date().toISOString();
  const conv = ensureHistoryConversation(session.activeHistoryConversationId);
  conv.date = msg.updatedAt;
  persistHistoryDeferred();
}

/* 「>厂商」派出去的那一轮，对方每一步只以 dispatch_step 发给前端画步骤流，从不进
   历史——主模型下一轮接手时就不知道对方改过哪些文件。精简后挂在这条助手消息上
   （前端只渲染 blocks，看不到这个字段），交接上下文时拿来做「本轮操作」摘要。 */
function noteDispatchStepsInHistory(steps) {
  if (!steps?.length) return;
  const message = ensureActiveAssistantHistoryMessage();
  if (!message) return;
  message.dispatchSteps = steps;
  persistHistoryDeferred();
}

function finalizeActiveAssistantHistory(status = "complete", cost = null) {
  if (session.activeHistoryTurnConversationId) session.activeHistoryConversationId = session.activeHistoryTurnConversationId;
  session.activeHistoryTurnOpen = false;
  session.activeHistoryTurnConversationId = null;
  if (!session.activeAssistantHistoryMessage) return;
  session.activeAssistantHistoryMessage.status = status;
  session.activeAssistantHistoryMessage.updatedAt = new Date().toISOString();
  if (cost != null) session.activeAssistantHistoryMessage.cost = cost;
  session.activeAssistantHistoryMessage.text = textFromHistoryBlocks(session.activeAssistantHistoryMessage.blocks);
  const conv = ensureHistoryConversation(session.activeHistoryConversationId);
  conv.date = session.activeAssistantHistoryMessage.updatedAt;
  persistHistoryImmediate();
  session.activeAssistantHistoryMessage = null;
}

function appendTaskLifecycleHistoryEvent(ev) {
  if (!session.activeHistoryConversationId || !isTaskLifecycleEvent(ev)) return;
  const existingTarget = ev.task_id ? taskHistoryTargets.get(ev.task_id) : null;
  const conversationId = existingTarget?.conversationId ?? session.activeHistoryConversationId;
  const conv = ensureHistoryConversation(conversationId);
  let target = existingTarget?.message;
  if (!target || !conv.messages.includes(target)) {
    target = session.activeHistoryTurnOpen && conversationId === session.activeHistoryConversationId
      ? ensureActiveAssistantHistoryMessage()
      : [...conv.messages].reverse().find(message => message.role === "assistant");
  }
  if (!target) return;
  if (ev.task_id && !existingTarget) {
    taskHistoryTargets.set(ev.task_id, { conversationId, message: target });
  }
  if (!Array.isArray(target.blocks)) target.blocks = [];
  if (!Array.isArray(target.raw)) target.raw = [];
  if (!Array.isArray(target.events)) target.events = [];
  const raw = cloneHistoryJson(ev);
  target.blocks.push({ type: "sdk_event", eventType: ev.subtype, raw });
  target.raw.push(raw);
  target.events.push(raw);
  target.updatedAt = new Date().toISOString();
  target.text = textFromHistoryBlocks(target.blocks);
  conv.date = target.updatedAt;
  persistHistoryDeferred();
  const terminalUpdate = ev.subtype === "task_updated"
    && ["completed", "failed", "killed"].includes(ev.patch?.status);
  if (ev.subtype === "task_notification" && ev.task_id) {
    clearTimeout(taskHistoryTargetTimers.get(ev.task_id));
    taskHistoryTargetTimers.delete(ev.task_id);
    taskHistoryTargets.delete(ev.task_id);
  } else if (terminalUpdate && ev.task_id) {
    scheduleTaskHistoryTargetCleanup(ev.task_id);
  }
}

function updateActiveConversationSession(nextSessionId, provider = "claude") {
  if (!session.activeHistoryConversationId || !nextSessionId) return;
  const conv = ensureHistoryConversation(session.activeHistoryConversationId, { sessionId: nextSessionId });
  conv.sessionId = nextSessionId;
  conv.sessionProvider = provider;
  conv.date = new Date().toISOString();
  persistHistoryDeferred();
}

function isOutboundToolUse(type) {
  return type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use";
}

function isOutboundToolResult(type) {
  return type === "tool_result" || type === "mcp_tool_result" || type?.includes("tool_result");
}

function persistOutboundAgentEvent(ev) {
  if (!session.activeHistoryConversationId || !ev?.type) return;
  if (ev.type === "session" && ev.sessionId) {
    updateActiveConversationSession(ev.sessionId, ev.provider || "claude");
    return;
  }
  if (isTaskLifecycleEvent(ev)) {
    appendTaskLifecycleHistoryEvent(ev);
    return;
  }
  if (ev.type === "user") {
    const results = ev.message?.content ?? ev.content;
    if (Array.isArray(results)) {
      const dispatchIds = new Set((session.activeAssistantHistoryMessage?.blocks || [])
        .filter(block => /(?:^|__|:|_|\/)dispatch_task$/.test(block.name || "")).map(block => block.id));
      const receipts = results.filter(block => block?.type === "tool_result" && dispatchIds.has(block.tool_use_id));
      appendAssistantHistoryBlocks(receipts, ev);
    }
    return;
  }
  if (ev.type === "assistant") {
    const content = ev.message?.content ?? ev.content ?? [];
    const blocks = normalizeAssistantHistoryBlocks(content);
    appendAssistantHistoryBlocks(blocks, ev, { rawMessage: ev.message ?? ev });
    return;
  }
  if (isOutboundToolUse(ev.type)) {
    appendAssistantHistoryBlocks([{
      type: ev.type,
      id: ev.id ?? "",
      name: ev.name ?? "tool",
      serverName: ev.server_name ?? ev.serverName ?? null,
      input: ev.input ?? {},
      raw: cloneHistoryJson(ev),
    }], ev);
    return;
  }
  if (isOutboundToolResult(ev.type)) {
    appendAssistantHistoryBlocks([{ type: ev.type, raw: cloneHistoryJson(ev) }], ev);
    return;
  }
  if (ev.type === "tool_progress" || ev.type === "tool_use_summary" || ev.type === "permission_denied" || ev.type === "task_notification") {
    appendAssistantHistoryBlocks([{ type: "sdk_event", eventType: ev.type, raw: cloneHistoryJson(ev) }], ev);
    return;
  }
  if (ev.type === "error") {
    appendAssistantHistoryBlocks([{
      type: "codex_error",
      message: ev.text || ev.message || "Assistant error",
      ...(ev.provider === "antigravity" ? {
        provider: ev.provider, retryable: ev.retryable === true, details: ev.details, userMessageId: ev.userMessageId,
      } : {}),
      raw: cloneHistoryJson(ev),
    }], ev);
    finalizeActiveAssistantHistory("error");
    return;
  }
  if (ev.type === "result") {
    if (ev.provider === "antigravity" && ev.status === "partial") {
      appendAssistantHistoryBlocks([{
        type: "antigravity_partial",
        message: ev.text,
        details: ev.details,
      }], ev);
      finalizeActiveAssistantHistory("partial");
      return;
    }
    finalizeActiveAssistantHistory(ev.subtype === "success" || !ev.is_error ? "complete" : "error", ev.total_cost_usd ?? null);
    return;
  }
  if (ev.type === "done") {
    finalizeActiveAssistantHistory("complete");
    return;
  }
  if (ev.type === "stopped") {
    finalizeActiveAssistantHistory("stopped");
  }
}

// ── Skills preload ─────────────────────────────────────────
function addSkillSlugsFromDir(slugs, dir) {
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry || entry.startsWith(".")) continue;
      try {
        // 只认真正装好的 skill：目录（或软链/junction 指向的目录）里得有 SKILL.md。
        // 断掉的 junction、synced 这种容器目录、空目录都不是能调用的 skill，
        // 列出来只会让 SDK 上报的列表和磁盘列表对不上。
        const st = lstatSync(join(dir, entry));
        if (!st.isDirectory() && !st.isSymbolicLink()) continue;
        if (existsSync(join(dir, entry, "SKILL.md"))) slugs.add(entry);
      } catch { /* skip */ }
    }
  } catch { /* dir not found */ }
}

function skillDirsForProvider(provider) {
  if (provider === "antigravity") {
    return [
      join(homedir(), ".gemini", "antigravity-cli", "builtin", "skills"),
      join(homedir(), ".gemini", "config", "skills"),
      join(homedir(), ".agents", "skills"),
      join(DEFAULT_CWD, ".agents", "skills"),
    ];
  }
  if (provider === "codex") {
    return [
      join(homedir(), ".codex", "skills"),
      join(homedir(), ".codex", "skills", ".system"),
      join(homedir(), ".agents", "skills"),
      join(DEFAULT_CWD, ".codex", "skills"),
      join(DEFAULT_CWD, ".codex", "skills", ".system"),
      join(DEFAULT_CWD, ".agents", "skills"),
    ];
  }
  return [
    join(homedir(), ".claude", "skills"),
    join(DEFAULT_CWD, ".claude", "skills"),
  ];
}

function normalizeSkillProvider(provider) {
  if (provider === "codex") return "codex";
  if (provider === "antigravity") return "antigravity";
  return "claude";
}

function loadSkillsFromDisk(provider = "claude") {
  const slugs = new Set();
  for (const dir of skillDirsForProvider(normalizeSkillProvider(provider))) {
    addSkillSlugsFromDir(slugs, dir);
  }
  return [...slugs].sort();
}

const cachedSkillsByProvider = {
  claude: loadSkillsFromDisk("claude"),
  codex: loadSkillsFromDisk("codex"),
  antigravity: loadSkillsFromDisk("antigravity"),
};
console.log(`Loaded ${cachedSkillsByProvider.claude.length} Claude, ${cachedSkillsByProvider.codex.length} Codex and ${cachedSkillsByProvider.antigravity.length} Antigravity skills from disk`);

/* 磁盘扫描只看得到 ~/.claude/skills 下的目录；插件技能（obsidian:*、chatcut:*）、
   synced 技能（anthropic-skills:*）、CLI 自带技能（code-review、loop…）和插件命令
   （multivendor:dispatch）只有 SDK 在 init 里才报得出来。以前每次 WS 重连 / 切账号
   都拿磁盘结果把 SDK 列表整个覆盖掉，于是「/」菜单时全时缺——发过一条消息之后
   才补齐。这里把 SDK 报过的单独存一份（落盘，重启也在），始终跟磁盘结果取并集。 */
const SDK_SKILLS_CACHE_FILE = join(DATA_DIR, "sdk-skills.json");
const sdkSkillsByProvider = { claude: [] };
try {
  if (existsSync(SDK_SKILLS_CACHE_FILE)) {
    const cached = JSON.parse(readFileSync(SDK_SKILLS_CACHE_FILE, "utf8"));
    if (Array.isArray(cached?.claude)) sdkSkillsByProvider.claude = cached.claude.filter((s) => typeof s === "string");
  }
} catch { /* 缓存坏了就当没有 */ }

function rememberSdkSkills(provider, ev) {
  const key = normalizeSkillProvider(provider);
  const skills = Array.isArray(ev?.skills) ? ev.skills : [];
  // slash_commands 里带命名空间的是插件提供的命令（如 multivendor:dispatch），
  // 用户同样是用「/」调用；不带命名空间的是 compact/init 这类 CLI 内置命令，前端另有内置清单。
  const pluginCommands = (Array.isArray(ev?.slash_commands) ? ev.slash_commands : [])
    .filter((name) => typeof name === "string" && name.includes(":"));
  const next = [...new Set([...skills, ...pluginCommands])].filter((s) => typeof s === "string" && s).sort();
  // An explicit empty discovery is authoritative. Older init events may omit
  // both fields, so those still fall back to the last known list.
  if (!Array.isArray(ev?.skills) && !Array.isArray(ev?.slash_commands)) return;
  // 每开一个 Claude 会话都会来一次 init，列表多半没变，没变就别重写文件
  const prev = sdkSkillsByProvider[key] ?? [];
  if (prev.length === next.length && prev.every((s, i) => s === next[i])) return;
  sdkSkillsByProvider[key] = next;
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SDK_SKILLS_CACHE_FILE, JSON.stringify(sdkSkillsByProvider, null, 2));
  } catch { /* 写不了只影响重启后的首屏 */ }
}

function skillsForProvider(provider) {
  const key = normalizeSkillProvider(provider);
  const merged = new Set([...loadSkillsFromDisk(key), ...(sdkSkillsByProvider[key] ?? [])]);
  cachedSkillsByProvider[key] = [...merged].sort();
  return cachedSkillsByProvider[key];
}

function sendSkillInit(send, provider) {
  const key = normalizeSkillProvider(provider);
  const skills = skillsForProvider(key);
  send({ type: "system", subtype: "init", provider: key, skills, slash_commands: skills });
}


// ── WeChat Bot In-Memory Session & Live Poller Loop ──────────
const activeWechatLogins = new Map();
let wechatPollingController = null;
const WECHAT_NOTIFY_MODES = new Set(["wechat", "all", "off"]);
const DEFAULT_WECHAT_NOTIFY_MODE = "wechat";
const wechatPeerContextTokens = new Map();

function normalizeWechatNotifyMode(value) {
  return WECHAT_NOTIFY_MODES.has(value) ? value : DEFAULT_WECHAT_NOTIFY_MODE;
}

function readWechatConfig(filePath = WECHAT_CONFIG_FILE) {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof raw?.token !== "string" || !raw.token || typeof raw.baseUrl !== "string" || !raw.baseUrl) return null;
    return {
      ...raw,
      notifyTicketsMode: normalizeWechatNotifyMode(raw.notifyTicketsMode),
    };
  } catch {
    return null;
  }
}

function readWechatSyncBuffer(filePath = WECHAT_SYNC_FILE) {
  try {
    const buffer = JSON.parse(readFileSync(filePath, "utf8"))?.get_updates_buf;
    return typeof buffer === "string" ? buffer : "";
  } catch {
    return "";
  }
}

function migrateDesktopWechatSession() {
  if (!DESKTOP_MODE || existsSync(WECHAT_CONFIG_FILE)) return;

  let latest;
  for (const entry of readdirSync(DATA_DIR, { withFileTypes: true })) {
    const match = /^wechat-bot-(\d+)\.json$/.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const filePath = join(DATA_DIR, entry.name);
    const config = readWechatConfig(filePath);
    if (!config) continue;
    const savedAt = Date.parse(config.savedAt);
    const time = Number.isFinite(savedAt) ? savedAt : statSync(filePath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (!latest || time > latest.time) latest = { port: match[1], config, time };
  }
  if (!latest) return;

  const buffer = readWechatSyncBuffer(join(DATA_DIR, `wechat-bot-${latest.port}.sync.json`));
  replaceJsonFile(WECHAT_SYNC_FILE, { get_updates_buf: buffer });
  // Publish the credentials after their matching cursor has been saved.
  replaceJsonFile(WECHAT_CONFIG_FILE, latest.config, 2);
}

function updateWechatConfig(patch) {
  const current = readWechatConfig();
  if (!current) return null;
  const next = {
    ...current,
    ...patch,
    notifyTicketsMode: normalizeWechatNotifyMode(patch?.notifyTicketsMode ?? current.notifyTicketsMode),
  };
  replaceJsonFile(WECHAT_CONFIG_FILE, next, 2);
  return next;
}

function rememberWechatPeerContext(sender, contextToken) {
  if (!sender) return;
  if (contextToken) wechatPeerContextTokens.set(sender, contextToken);
  try {
    const current = readWechatConfig();
    if (!current) return;
    const nextToken = resolveWechatPeerContextToken(sender, current);
    if (current.lastPeer === sender && current.lastContextToken === nextToken) return;
    updateWechatConfig({
      lastPeer: sender,
      lastContextToken: nextToken,
    });
  } catch { /* non-critical persistence */ }
}

function resolveWechatPeerContextToken(peer, config = readWechatConfig()) {
  if (peer && wechatPeerContextTokens.has(peer)) return wechatPeerContextTokens.get(peer);
  return peer && config?.lastPeer === peer ? config.lastContextToken || undefined : undefined;
}

// 每个微信 sender 的对话历史（多轮上下文）
// 结构 Map<sender, { turns: [{role, content}], lastAt: number }>
// 使用 Anthropic SDK messages.create() 直接传结构化消息，彻底绕开 thinking signature 问题
const wechatSenderSessions = new Map();
const WECHAT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 分钟无消息自动开启新对话
const WECHAT_MAX_HISTORY_TURNS = 10;           // 最多保留 10 轮（5 来 5 回）
const WECHAT_HISTORY_FILE = join(DATA_DIR, `wechat-history-${PORT}.json`);

// 启动时从文件恢复历史
try {
  if (existsSync(WECHAT_HISTORY_FILE)) {
    const raw = JSON.parse(readFileSync(WECHAT_HISTORY_FILE, "utf8"));
    for (const [sender, entry] of Object.entries(raw)) {
      wechatSenderSessions.set(sender, entry);
    }
    console.log(`[WeChat] Restored history for ${wechatSenderSessions.size} senders.`);
  }
} catch { }

function saveWechatHistory() {
  try {
    const obj = Object.fromEntries(wechatSenderSessions);
    writeFileSync(WECHAT_HISTORY_FILE, JSON.stringify(obj), "utf8");
  } catch { }
}

// 根据当前激活的账号配置构建 Anthropic SDK 客户端
// claude 会员返回 null —— OAuth token 不能直接调 API，需走 query()
function buildAnthropicClientForWechat(profileData) {
  const active = getActiveProfile(profileData);
  const DEFAULT_MODEL = "claude-sonnet-5-5";

  // claude 会员：OAuth token 仅供网页端使用，直接调 API 会触发 429
  // 返回 null，调用方改走 query() 路径
  if (!active || active.provider === "claude") return null;

  // 直接 Anthropic API Key
  if (active.provider === "anthropic") {
    const model = active.sonnetModel || active.opusModel || DEFAULT_MODEL;
    return { client: new Anthropic(anthropicClientOptions(active)), model };
  }

  // 第三方兼容接口（DeepSeek / OpenRouter / custom）：Bearer token + 自定义 baseURL
  // 模型名去掉 Claude Code 内部的 ~ 前缀
  const model = (active.sonnetModel || active.opusModel || DEFAULT_MODEL).replace(/^~/, "");
  return {
    client: new Anthropic(anthropicClientOptions(active)),
    model,
  };
}

function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

async function requestWechat(baseUrl, token, endpoint, body = {}) {
  const url = `${baseUrl.replace(/\/$/, "")}/${endpoint.replace(/^\//, "")}`;
  const headers = {
    "Content-Type": "application/json",
    "AuthorizationType": "ilink_bot_token",
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": "132099",
    "X-WECHAT-UIN": randomWechatUin(),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...body,
      base_info: { channel_version: "2.4.3", bot_agent: "inkfellow-wechat" }
    })
  });
  if (!res.ok) throw new Error(`WeChat Gateway HTTP ${res.status}`);
  return res.json();
}

function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptAesEcb(ciphertext, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseWechatAesKey(aesKeyBase64) {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`Invalid WeChat media aes_key length: ${decoded.length}`);
}

function normalizeWechatAesKeyBase64(hexOrBase64) {
  const value = String(hexOrBase64 || "");
  if (/^[0-9a-fA-F]{32}$/.test(value)) {
    return Buffer.from(value, "hex").toString("base64");
  }
  return value;
}

function buildWechatCdnDownloadUrl(encryptQueryParam) {
  return `${WECHAT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
}

function buildWechatCdnUploadUrl(uploadParam, filekey) {
  return `${WECHAT_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

function getMimeFromFileName(fileName) {
  return WECHAT_MIME_BY_EXT[extname(fileName).toLowerCase()] || "application/octet-stream";
}

function sniffImageMime(data, fallback = "application/octet-stream") {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return fallback;
}

function extFromMime(mime, fallback = ".bin") {
  const entry = Object.entries(WECHAT_MIME_BY_EXT).find(([, value]) => value === mime);
  return entry?.[0] || fallback;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWechatCdnBytes(media) {
  const url = media.full_url || buildWechatCdnDownloadUrl(media.encrypt_query_param);
  const res = await fetchWithTimeout(url, {}, 30000);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`WeChat CDN download ${res.status}: ${body.slice(0, 120)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function downloadWechatMediaItem(item) {
  let kind = "";
  let media = null;
  let aesKeyBase64 = "";
  let fileName = "";
  let mime = "application/octet-stream";

  if (item.type === WECHAT_MESSAGE_ITEM_TYPE.IMAGE) {
    const image = item.image_item;
    media = image?.media || image?.thumb_media;
    if (!media?.encrypt_query_param && !media?.full_url) return null;
    aesKeyBase64 = normalizeWechatAesKeyBase64(image?.aeskey || media.aes_key || "");
    kind = "image";
  } else if (item.type === WECHAT_MESSAGE_ITEM_TYPE.VOICE) {
    const voice = item.voice_item;
    media = voice?.media;
    if (!media?.encrypt_query_param && !media?.full_url) return null;
    aesKeyBase64 = normalizeWechatAesKeyBase64(media.aes_key || "");
    kind = "voice";
    fileName = "voice.silk";
    mime = "audio/silk";
  } else if (item.type === WECHAT_MESSAGE_ITEM_TYPE.FILE) {
    const file = item.file_item;
    media = file?.media;
    if (!media?.encrypt_query_param && !media?.full_url) return null;
    aesKeyBase64 = normalizeWechatAesKeyBase64(media.aes_key || "");
    kind = "file";
    fileName = file?.file_name || "attachment.bin";
    mime = getMimeFromFileName(fileName);
  } else if (item.type === WECHAT_MESSAGE_ITEM_TYPE.VIDEO) {
    const video = item.video_item;
    media = video?.media;
    if (!media?.encrypt_query_param && !media?.full_url) return null;
    aesKeyBase64 = normalizeWechatAesKeyBase64(media.aes_key || "");
    kind = "video";
    fileName = "video.mp4";
    mime = "video/mp4";
  } else {
    return null;
  }

  const encryptedOrPlain = await fetchWechatCdnBytes(media);
  const data = aesKeyBase64 ? decryptAesEcb(encryptedOrPlain, parseWechatAesKey(aesKeyBase64)) : encryptedOrPlain;
  if (data.length > WECHAT_MAX_MEDIA_BYTES) {
    throw new Error(`media too large (${data.length} bytes)`);
  }

  if (kind === "image") {
    mime = sniffImageMime(data, "image/jpeg");
    fileName = `image-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${extFromMime(mime, ".jpg")}`;
  } else {
    const safeBase = basename(fileName).replace(/[^\w.\-()\u4e00-\u9fa5]/g, "_") || `${kind}.bin`;
    fileName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safeBase}`;
  }

  const filePath = join(WECHAT_MEDIA_DIR, fileName);
  writeFileSync(filePath, data);
  return { kind, fileName, filePath, mime, size: data.length, data };
}

async function uploadWechatMediaFile(baseUrl, token, toUser, filePath) {
  const data = readFileSync(filePath);
  if (data.length > WECHAT_MAX_MEDIA_BYTES) {
    throw new Error(`media too large for WeChat upload (${data.length} bytes)`);
  }

  const mime = getMimeFromFileName(filePath);
  const mediaType = mime.startsWith("image/")
    ? WECHAT_UPLOAD_MEDIA_TYPE.IMAGE
    : mime.startsWith("video/")
      ? WECHAT_UPLOAD_MEDIA_TYPE.VIDEO
      : WECHAT_UPLOAD_MEDIA_TYPE.FILE;
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);
  const rawsize = data.length;
  const rawfilemd5 = crypto.createHash("md5").update(data).digest("hex");
  const filesize = aesEcbPaddedSize(rawsize);

  const uploadResp = await requestWechat(baseUrl, token, "ilink/bot/getuploadurl", {
    filekey,
    media_type: mediaType,
    to_user_id: toUser,
    rawsize,
    rawfilemd5,
    filesize,
    no_need_thumb: true,
    aeskey: aeskey.toString("hex"),
  });
  const uploadParam = uploadResp.upload_param;
  if (!uploadParam && !uploadResp.upload_full_url) {
    throw new Error(`getuploadurl returned no upload_param: ${JSON.stringify(uploadResp).slice(0, 300)}`);
  }

  const ciphertext = encryptAesEcb(data, aeskey);
  const uploadUrl = uploadResp.upload_full_url || buildWechatCdnUploadUrl(uploadParam, filekey);
  const uploadRes = await fetchWithTimeout(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(ciphertext),
  }, 30000);
  if (uploadRes.status !== 200) {
    const errText = uploadRes.headers.get("x-error-message") || await uploadRes.text().catch(() => "");
    throw new Error(`WeChat CDN upload ${uploadRes.status}: ${errText.slice(0, 160)}`);
  }

  const downloadParam = uploadRes.headers.get("x-encrypted-param");
  if (!downloadParam) {
    throw new Error("WeChat CDN upload response missing x-encrypted-param");
  }

  const aesKeyForMessage = Buffer.from(aeskey.toString("hex")).toString("base64");
  if (mediaType === WECHAT_UPLOAD_MEDIA_TYPE.IMAGE) {
    return {
      type: WECHAT_MESSAGE_ITEM_TYPE.IMAGE,
      image_item: {
        media: { encrypt_query_param: downloadParam, aes_key: aesKeyForMessage, encrypt_type: 1 },
        aeskey: aeskey.toString("hex"),
        mid_size: filesize,
      },
    };
  }
  if (mediaType === WECHAT_UPLOAD_MEDIA_TYPE.VIDEO) {
    return {
      type: WECHAT_MESSAGE_ITEM_TYPE.VIDEO,
      video_item: {
        media: { encrypt_query_param: downloadParam, aes_key: aesKeyForMessage, encrypt_type: 1 },
        video_size: filesize,
      },
    };
  }
  return {
    type: WECHAT_MESSAGE_ITEM_TYPE.FILE,
    file_item: {
      media: { encrypt_query_param: downloadParam, aes_key: aesKeyForMessage, encrypt_type: 1 },
      file_name: basename(filePath),
      len: String(rawsize),
    },
  };
}

async function sendWechatItem(baseUrl, token, toUser, item, contextToken = undefined) {
  const clientId = `inkfellow-wechat-${crypto.randomUUID()}`;
  await requestWechat(baseUrl, token, "ilink/bot/sendmessage", {
    msg: {
      from_user_id: "",
      to_user_id: toUser,
      client_id: clientId,
      message_type: 2, // MessageType.BOT
      message_state: 2, // MessageState.FINISH
      item_list: [item],
      context_token: contextToken || undefined,
    }
  });
}

async function sendWechatMessage(baseUrl, token, toUser, text, contextToken = undefined) {
  await sendWechatItem(baseUrl, token, toUser, {
    type: WECHAT_MESSAGE_ITEM_TYPE.TEXT,
    text_item: { text: text }
  }, contextToken);
}

const WECHAT_OUTBOUND_EXT_PATTERN = "(?:png|jpe?g|webp|gif|mp4|mov|webm|pdf|docx?|xlsx?|pptx?|md|markdown|txt|csv|json|zip|mp3|wav|m4a)";

function extractWechatOutboundMediaRefs(text) {
  const refs = [];
  const seen = new Set();
  const extRe = new RegExp(`\\.${WECHAT_OUTBOUND_EXT_PATTERN}(?:[?#].*)?$`, "i");
  const addRef = (raw, target) => {
    const clean = String(target || "")
      .trim()
      .replace(/^<(.+)>$/, "$1")
      .replace(/^["'](.+)["']$/, "$1");
    if (!clean || seen.has(clean)) return;
    if (!extRe.test(clean)) return;
    seen.add(clean);
    refs.push({ raw, target: clean });
  };

  const markdownImageRe = /!\[[^\]]*]\((<[^>\n]+>|[^)\n]+)\)/g;
  let match;
  while ((match = markdownImageRe.exec(text)) !== null) {
    addRef(match[0], match[1]);
  }

  const markdownLinkRe = /(?<!!)\[[^\]]+]\((<[^>\n]+>|[^)\n]+)\)/g;
  while ((match = markdownLinkRe.exec(text)) !== null) {
    addRef(match[0], match[1]);
  }

  const pathRe = new RegExp(
    "(`?)(file:\\/\\/\\/[^`'\")\\s<>]+\\." + WECHAT_OUTBOUND_EXT_PATTERN
    + "|[A-Za-z]:[\\\\/][^`'\")\\s<>]+\\." + WECHAT_OUTBOUND_EXT_PATTERN
    + "|\\/[^`'\")\\s<>]+\\." + WECHAT_OUTBOUND_EXT_PATTERN
    + "|(?:\\.{1,2}\\/|claude-chat\\/data\\/|data\\/|wechat-media-\\d+\\/)[^`'\")\\s<>]+\\." + WECHAT_OUTBOUND_EXT_PATTERN
    + ")\\1",
    "gi",
  );
  while ((match = pathRe.exec(text)) !== null) {
    addRef(match[0], match[2]);
  }

  return refs.slice(0, 9);
}

function resolveWechatOutboundLocalPath(target) {
  let clean = String(target || "")
    .trim()
    .replace(/^file:\/\//i, "")
    .replace(/[?#].*$/, "");
  if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(clean)) {
    clean = clean.slice(1);
  }
  if (!clean || /^https?:\/\//i.test(clean)) return null;
  const candidates = [
    isAbsolute(clean) ? clean : resolve(DEFAULT_CWD, clean),
    isAbsolute(clean) ? clean : resolve(process.cwd(), clean),
    isAbsolute(clean) ? clean : resolve(__dirname, clean),
  ];
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (st.isFile()) return candidate;
    } catch { }
  }
  return null;
}

/** 超过微信上传上限的视频自动用 ffmpeg 压一份 720p 手机预览版，原片保留在电脑上。 */
function prepareWechatOutboundVideo(localPath) {
  const mime = getMimeFromFileName(localPath);
  if (!mime.startsWith("video/")) return { uploadPath: localPath, compressed: false };
  const st = statSync(localPath, { throwIfNoEntry: false });
  if (!st || st.size <= WECHAT_MAX_MEDIA_BYTES) return { uploadPath: localPath, compressed: false };
  const previewPath = join(WECHAT_MEDIA_DIR, `preview-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.mp4`);
  const res = spawnSync("ffmpeg", [
    "-y", "-i", localPath,
    "-vf", "scale='min(720,iw)':-2",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    previewPath,
  ], { windowsHide: true, timeout: 120_000 });
  if (res.status === 0 && existsSync(previewPath)) {
    const outStat = statSync(previewPath, { throwIfNoEntry: false });
    if (outStat && outStat.size <= WECHAT_MAX_MEDIA_BYTES) {
      return { uploadPath: previewPath, compressed: true, cleanupPath: previewPath };
    }
    try { unlinkSync(previewPath); } catch {}
  }
  return { uploadPath: localPath, compressed: false };
}

async function downloadOutboundRemoteMedia(target) {
  const url = new URL(target);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const res = await fetchWithTimeout(url.toString(), {}, 20000);
  if (!res.ok) throw new Error(`download ${res.status}`);

  const contentLength = Number.parseInt(res.headers.get("content-length") || "0", 10);
  if (contentLength > WECHAT_MAX_MEDIA_BYTES) {
    throw new Error(`remote media too large (${contentLength} bytes)`);
  }

  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > WECHAT_MAX_MEDIA_BYTES) {
    throw new Error(`remote media too large (${data.length} bytes)`);
  }

  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  let ext = extFromMime(contentType, "");
  if (!ext) ext = extname(url.pathname).toLowerCase() || ".bin";
  const fileName = `outbound-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`;
  const filePath = join(WECHAT_MEDIA_DIR, fileName);
  writeFileSync(filePath, data);
  return filePath;
}

async function sendWechatResponseWithMedia(baseUrl, token, toUser, text, contextToken = undefined) {
  const refs = extractWechatOutboundMediaRefs(text);
  if (refs.length === 0) {
    console.log("[WeChat Media] No outbound media refs found in response.");
    await sendWechatMessage(baseUrl, token, toUser, text, contextToken);
    return;
  }
  console.log(`[WeChat Media] Found ${refs.length} outbound media ref(s): ${refs.map(r => r.target).join(", ")}`);

  let caption = text;
  for (const ref of refs) {
    caption = caption.replace(ref.raw, "").trim();
  }
  if (caption) {
    await sendWechatMessage(baseUrl, token, toUser, caption, contextToken);
  }

  for (const ref of refs) {
    let cleanupPath = null;
    try {
      const localPath = resolveWechatOutboundLocalPath(ref.target) || await downloadOutboundRemoteMedia(ref.target);
      if (!localPath) continue;
      const prepared = prepareWechatOutboundVideo(localPath);
      cleanupPath = prepared.cleanupPath || null;
      const item = await uploadWechatMediaFile(baseUrl, token, toUser, prepared.uploadPath);
      await sendWechatItem(baseUrl, token, toUser, item, contextToken);
      if (prepared.compressed) {
        await sendWechatMessage(baseUrl, token, toUser, `（已发送手机预览版，原片已保存在电脑：${localPath}）`, contextToken).catch(() => {});
      }
      console.log(`[WeChat Media] Sent outbound media: ${prepared.uploadPath}`);
    } catch (err) {
      console.warn(`[WeChat Media] Failed to send outbound media ${ref.target}: ${err.message}`);
      await sendWechatMessage(baseUrl, token, toUser, `附件发送失败（${basename(ref.target)}）：${err.message}`, contextToken).catch(() => {});
    } finally {
      if (cleanupPath) try { unlinkSync(cleanupPath); } catch {}
    }
  }
}

async function sendWechatTyping(baseUrl, token, toUser, status = 1, contextToken = undefined) {
  try {
    const config = await requestWechat(baseUrl, token, "ilink/bot/getconfig", {
      ilink_user_id: toUser,
      context_token: contextToken || undefined,
    });
    if (config.typing_ticket) {
      await requestWechat(baseUrl, token, "ilink/bot/sendtyping", {
        ilink_user_id: toUser,
        typing_ticket: config.typing_ticket,
        status
      });
    }
  } catch {}
}

function extractWechatTextParts(msg) {
  const parts = [];
  for (const item of msg.item_list || []) {
    if (item.type === WECHAT_MESSAGE_ITEM_TYPE.TEXT && item.text_item?.text) {
      parts.push(String(item.text_item.text));
    }
    if (item.type === WECHAT_MESSAGE_ITEM_TYPE.VOICE) {
      const spoken = item.voice_item?.voice_to_text || item.voice_item?.text;
      if (spoken) parts.push(String(spoken));
    }
  }
  return parts.map(t => t.trim()).filter(Boolean);
}

function buildWechatPrompt(textParts, mediaFiles) {
  const userText = textParts.join("\n").trim();
  if (userText) return userText;
  if (mediaFiles.some(f => f.kind === "image")) return "请分析我发来的图片。";
  if (mediaFiles.some(f => f.kind === "voice")) return "请处理我发来的语音消息。";
  if (mediaFiles.length > 0) return "请处理我发来的文件。";
  return "";
}

function formatWechatMediaSummary(mediaFiles) {
  if (mediaFiles.length === 0) return "";
  return mediaFiles.map((file, idx) =>
    `[${idx + 1}] ${file.kind}: ${file.fileName}, ${file.mime}, ${file.size} bytes, saved at ${file.filePath}`
  ).join("\n");
}

function buildWechatUserContent(prompt, mediaFiles, { includeImageBlocks }) {
  const supportedImages = mediaFiles.filter(file =>
    file.kind === "image" &&
    Object.values(WECHAT_IMAGE_MIME_BY_EXT).includes(file.mime) &&
    file.size <= WECHAT_MAX_INLINE_IMAGE_BYTES
  );
  const imageBlocks = includeImageBlocks
    ? supportedImages.map(file => ({
      type: "image",
      source: {
        type: "base64",
        media_type: file.mime,
        data: file.data.toString("base64"),
      },
    }))
    : [];

  const nonInlineMedia = mediaFiles.filter(file => !supportedImages.includes(file));
  const summary = formatWechatMediaSummary(nonInlineMedia);
  const text = summary
    ? `${prompt}\n\n收到以下附件，已保存到服务器本地路径，必要时可按路径读取：\n${summary}`
    : prompt;
  return [{ type: "text", text }, ...imageBlocks];
}

function summarizeWechatHistoryPrompt(prompt, mediaFiles) {
  const summary = formatWechatMediaSummary(mediaFiles);
  return summary ? `${prompt}\n\n附件：\n${summary}` : prompt;
}

const wechatInboundBuffers = new Map();

function formatWechatQuickStatus() {
  const cfg = resolveStrategistRuntimeConfig();
  const profiles = readProfiles();
  const prof = profiles.profiles.find(p => p.id === cfg.profileId) || getActiveProfile(profiles);
  const modelLabel = [prof?.name || prof?.provider, cfg.model].filter(Boolean).join(" / ") || "默认模型";
  const all = ticketStore.list({ limit: 40 });
  const attention = all.filter(t => t.status === "needs_attention");
  const running = all.filter(t => t.status === "running");
  const queued = all.filter(t => t.status === "queued");
  const lines = [
    `🟢 电脑在线 · ✦ Fellow（${modelLabel}）`,
    `后台任务：需拍板 ${attention.length} · 执行中 ${running.length} · 排队中 ${queued.length}`,
  ];
  const describe = (t, icon) => {
    const step = t.execution?.lastStepLabel ? `（${t.execution.lastStepLabel}）` : "";
    const reason = t.result?.attentionReason ? ` — ${t.result.attentionReason}` : "";
    return `${icon} ${t.title}${step}${reason}`;
  };
  for (const t of attention.slice(0, 5)) lines.push(describe(t, "⚠️"));
  for (const t of running.slice(0, 5)) lines.push(describe(t, "⏳"));
  for (const t of queued.slice(0, 3)) lines.push(describe(t, "🕒"));
  if (!attention.length && !running.length && !queued.length) {
    lines.push("当前没有运行中的后台任务，随时可以派活。");
  }
  return lines.join("\n");
}

function flushWechatInboundBuffer(sender) {
  const buf = wechatInboundBuffers.get(sender);
  if (!buf) return;
  wechatInboundBuffers.delete(sender);
  if (buf.timer) clearTimeout(buf.timer);
  const prompt = buildWechatPrompt(buf.textParts, buf.mediaFiles);
  if (!prompt) return;
  processWechatQuery(buf.baseUrl, buf.token, sender, prompt, buf.contextToken, buf.abortSignal, buf.mediaFiles);
}

async function handleWechatInboundMessage(baseUrl, token, msg, abortSignal) {
  const sender = msg.from_user_id;
  const contextToken = msg.context_token;
  if (!sender) return;
  rememberWechatPeerContext(sender, contextToken);

  const textParts = extractWechatTextParts(msg);
  const mediaItems = (msg.item_list || []).filter(item =>
    item.type === WECHAT_MESSAGE_ITEM_TYPE.IMAGE ||
    item.type === WECHAT_MESSAGE_ITEM_TYPE.VOICE ||
    item.type === WECHAT_MESSAGE_ITEM_TYPE.FILE ||
    item.type === WECHAT_MESSAGE_ITEM_TYPE.VIDEO
  );

  const mediaFiles = [];
  for (const item of mediaItems) {
    try {
      const file = await downloadWechatMediaItem(item);
      if (file) mediaFiles.push(file);
    } catch (err) {
      console.warn(`[WeChat Media] Failed to download inbound media from ${sender}: ${err.message}`);
      await sendWechatMessage(baseUrl, token, sender, `附件下载失败：${err.message}`, contextToken).catch(() => {});
    }
  }

  const prompt = buildWechatPrompt(textParts, mediaFiles);
  if (!prompt) return;

  console.log(`[WeChat Inbound] message from ${sender}: "${prompt}" media=${mediaFiles.length}`);

  // 极速状态指令：0 延迟不消耗模型额度，直接回报电脑在线状态与后台任务盘面
  if (mediaFiles.length === 0 && /^(状态|进度|\/status|在吗)$/i.test(prompt)) {
    sendWechatMessage(baseUrl, token, sender, formatWechatQuickStatus(), contextToken).catch(() => {});
    return;
  }

  // 微信端快捷指令：与桌面端 ✦ Fellow 的「整理记忆」对齐（不丢长期记忆与运行中的后台任务）
  if (mediaFiles.length === 0 && /^(整理记忆|新对话|new|\/new|重新开始|清除记忆)$/i.test(prompt)) {
    flushWechatInboundBuffer(sender);
    void compactStrategistMemory().then((result) => {
      const reply = result.ok
        ? "已整理记忆并开启干净上下文（长期记忆和正在运行的后台任务均已保留）。"
        : (result.error || "Fellow 正在回复中，请稍后再试。");
      return sendWechatMessage(baseUrl, token, sender, reply, contextToken);
    }).catch((err) => {
      sendWechatMessage(baseUrl, token, sender, `整理记忆失败：${err.message || err}`, contextToken).catch(() => {});
    });
    return;
  }

  // 3 秒防抖聚合：手机微信连发 2~3 条碎消息/语音时合并为一条完整指令交给 Fellow
  if (WECHAT_DEBOUNCE_MS <= 0) {
    processWechatQuery(baseUrl, token, sender, prompt, contextToken, abortSignal, mediaFiles);
    return;
  }
  const existing = wechatInboundBuffers.get(sender);
  if (existing) {
    clearTimeout(existing.timer);
    existing.textParts.push(...textParts);
    existing.mediaFiles.push(...mediaFiles);
    existing.contextToken = contextToken || existing.contextToken;
    existing.baseUrl = baseUrl;
    existing.token = token;
    existing.abortSignal = abortSignal;
    existing.timer = setTimeout(() => flushWechatInboundBuffer(sender), WECHAT_DEBOUNCE_MS);
    existing.timer.unref?.();
    return;
  }
  const entry = {
    baseUrl,
    token,
    contextToken,
    abortSignal,
    textParts: [...textParts],
    mediaFiles: [...mediaFiles],
    timer: setTimeout(() => flushWechatInboundBuffer(sender), WECHAT_DEBOUNCE_MS),
  };
  entry.timer.unref?.();
  wechatInboundBuffers.set(sender, entry);
}

async function startWechatPolling(baseUrl, token, initialBuf = "") {
  if (wechatPollingController) {
    wechatPollingController.abort();
  }
  
  const ac = new AbortController();
  wechatPollingController = ac;
  let getUpdatesBuf = initialBuf;

  console.log(`[WeChat Loop] Poller initiated on base: ${baseUrl}`);

  (async () => {
    while (!ac.signal.aborted) {
      try {
        const resp = await requestWechat(baseUrl, token, "ilink/bot/getupdates", {
          get_updates_buf: getUpdatesBuf
        });

        if (ac.signal.aborted) break;

        const isApiError = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
        if (isApiError) {
          console.warn(`[WeChat Loop] Polling error ret=${resp.ret} errcode=${resp.errcode}. Backing off...`);
          await new Promise(r => setTimeout(r, 5000));
          continue;
        }

        if (resp.get_updates_buf) {
          getUpdatesBuf = resp.get_updates_buf;
          writeJsonFile(WECHAT_SYNC_FILE, { get_updates_buf: getUpdatesBuf });
        }

        const messages = resp.msgs ?? [];
        for (const msg of messages) {
          handleWechatInboundMessage(baseUrl, token, msg, ac.signal).catch(err => {
            console.error("[WeChat Loop] Error handling inbound message:", err.message);
          });
        }
      } catch (err) {
        if (ac.signal.aborted) break;
        console.error("[WeChat Loop] Error polling updates:", err.message);
        await new Promise(r => setTimeout(r, 5000));
      }
    }
    console.log("[WeChat Loop] Poller stopped successfully.");
  })();
}

function normalizeProviderSelector(value) {
  return String(value || "").trim().toLocaleLowerCase();
}

// 用户嘴上说的名字和 provider 字段对不上：会打 ">gemini"，但那家的 provider
// 叫 antigravity。别名只在 id/provider/name 都没命中时兜底。
const DISPATCH_ALIASES = {
  gemini: "antigravity",
  agy: "antigravity",
  gpt: "codex",
  chatgpt: "codex",
};

export function resolveDispatchProfile(profileData, selector) {
  const wanted = normalizeProviderSelector(selector);
  if (!wanted) return null;
  const profiles = (Array.isArray(profileData?.profiles) ? profileData.profiles : []).filter(profile => !profile.hidden);
  const aliased = DISPATCH_ALIASES[wanted];
  return profiles.find(profile => normalizeProviderSelector(profile.id) === wanted)
    ?? profiles.find(profile => normalizeProviderSelector(profile.provider) === wanted)
    ?? profiles.find(profile => normalizeProviderSelector(profile.name) === wanted)
    ?? (aliased ? profiles.find(profile => normalizeProviderSelector(profile.provider) === aliased) : null)
    ?? null;
}

function dispatchModelForProfile(profile) {
  if (!profile) return "";
  if (profile.provider === "codex") {
    refreshCodexModelCatalog();
    return codexProvider.defaultDispatchModel();
  }
  if (profile.provider === "antigravity") {
    return agyProvider.defaultDispatchModel();
  }
  if (profile.provider === "claude") {
    return profile.sonnetModel || profile.opusModel || "claude-sonnet-5-5";
  }
  return profile.sonnetModel || profile.opusModel || profile.haikuModel || "";
}

function resolveDispatchModel(profile, requestedModel) {
  const model = requestedModel || dispatchModelForProfile(profile);
  if (model === null) {
    throw new Error(`${profile.name || profile.provider} 当前没有可自动派单的均衡或轻量模型，请手动指定工单模型。`);
  }
  return model;
}

export function listDispatchProviders(profileData = readProfiles()) {
  return (profileData?.profiles ?? []).filter(profile => !profile.hidden).map(profile => ({
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    goodAt: profile.goodAt || PROVIDER_GOOD_AT[profile.provider] || PROVIDER_GOOD_AT.custom,
    model: dispatchModelForProfile(profile),
  }));
}

function unavailableProviderMessage(profileData, selector) {
  const available = listDispatchProviders(profileData)
    .map(profile => `${profile.name}（${profile.provider}）`)
    .join("、");
  return `未找到可派发的厂商「${String(selector || "").trim() || "（空）"}」。当前可用厂商：${available || "无"}`;
}

// 主模型自主判断并派发给其他厂商的能力开关。关闭时只保留 ">厂商 任务" 的手动派发，
// 主模型看不到 dispatch_to_provider / list_providers 工具，不会自作主张外包。
const DISPATCH_AUTO_ENABLED = process.env.INKFELLOW_DISPATCH_AUTO === "1";

/** 派发步骤的关联键：前端从 tool_use 的 input 里能算出同样的值，用来把步骤挂回正确的卡片 */
function dispatchStepKey(provider, task) {
  return `${String(provider || "").trim()}|${String(task || "").trim().slice(0, 100)}`;
}

// ── 派发会话续接 ───────────────────────────────────────────────────────────
// 同一条对话里再次派给同一个厂商时接着上一轮说，对方记得刚才做过什么。
// 边界取「对话 + 厂商账号」：换对话是新话题，换厂商本来就是另一个模型的会话。
//
// 只放内存，进程重启即失效。这是有意的——sessionId 的另一半在对方 CLI 的
// 会话存储里，我们无法保证它还在；宁可开一个新会话，也不要拿着可能失效的 id
// 让用户以为对方记得。
const DISPATCH_SESSIONS = new Map();
const DISPATCH_SESSION_LIMIT = 200;

function dispatchSessionKey(conversationId, profileId) {
  return `${String(conversationId || "").trim()}|${String(profileId || "").trim()}`;
}

export function rememberDispatchSession(conversationId, profileId, sessionId) {
  if (!conversationId || !profileId || !sessionId) return;
  const key = dispatchSessionKey(conversationId, profileId);
  // 重新 set 一次让它排到 Map 末尾，下面按插入序淘汰时才是真正的 LRU
  DISPATCH_SESSIONS.delete(key);
  DISPATCH_SESSIONS.set(key, sessionId);
  while (DISPATCH_SESSIONS.size > DISPATCH_SESSION_LIMIT) {
    const oldest = DISPATCH_SESSIONS.keys().next().value;
    if (oldest === undefined) break;
    DISPATCH_SESSIONS.delete(oldest);
  }
}

export function recallDispatchSession(conversationId, profileId) {
  if (!conversationId || !profileId) return null;
  return DISPATCH_SESSIONS.get(dispatchSessionKey(conversationId, profileId)) || null;
}

/**
 * 丢弃会话记录。expectedSessionId 有值时做「比对再删」——并发派同一家时，
 * 后来者会新建一条会话写进同一个 key；先来的那条失败后若无条件删除，
 * 删掉的是别人刚写进去的好会话，而对方不会再写回来（noteSession 见 id 没变
 * 就不重复上报），那条上下文就永久丢了。
 */
export function dropDispatchSession(conversationId, profileId, expectedSessionId = null) {
  if (!conversationId || !profileId) return;
  const key = dispatchSessionKey(conversationId, profileId);
  if (expectedSessionId && DISPATCH_SESSIONS.get(key) !== expectedSessionId) return;
  DISPATCH_SESSIONS.delete(key);
}

// 同一个 (对话, 厂商) 正在派发中的计数。并发派同一家时，后来者不去续接同一个
// 会话——两个进程同时往一条 thread 里写，对方那边的历史会交错成谁也读不懂的样子。
// 不加锁排队：派发动辄几分钟，排队会让第二个请求看起来像卡死。
//
// 必须计数而不是 Set：三个并发时，第一个跑完就把标记删了，第三个会误以为没人
// 在跑而去续接一条正被写的 thread。租约也只允许释放一次，重复调用不会把别人的
// 计数减掉。
const DISPATCH_INFLIGHT = new Map();

export function isDispatchInflight(conversationId, profileId) {
  if (!conversationId || !profileId) return false;
  return (DISPATCH_INFLIGHT.get(dispatchSessionKey(conversationId, profileId)) || 0) > 0;
}

export function markDispatchInflight(conversationId, profileId) {
  if (!conversationId || !profileId) return () => {};
  const key = dispatchSessionKey(conversationId, profileId);
  DISPATCH_INFLIGHT.set(key, (DISPATCH_INFLIGHT.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (DISPATCH_INFLIGHT.get(key) || 1) - 1;
    if (next > 0) DISPATCH_INFLIGHT.set(key, next);
    else DISPATCH_INFLIGHT.delete(key);
  };
}

// reset 之后，那些还在跑的派发迟早会回调 onSession。没有代际保护的话，它们会把
// 刚清掉的会话又填回去，于是「新对话」接上了旧话题的上下文。
// 每清一次该对话就 +1，回调时对不上代际就丢弃。
// 所有正在跑的派发的 AbortController。
//
// 不能靠闭包捕获外层 ac：持久 Query 只在首次 start(options) 时建 MCP server，
// 之后每一轮都复用同一个闭包，拿到的永远是第一轮的 signal；而且 Claude 主模型
// 的停止走的是 claudeRuntime.interrupt()，压根不会 abort 那个 ac。两条加起来，
// 自动派发出去的子进程按停止后会一直跑到自然结束。
// 改成注册表：停止时统一 abort，不依赖谁捕获了什么。
const ACTIVE_DISPATCH_ABORTS = new DispatchAbortRegistry();

const DISPATCH_GENERATION = new Map();

export function dispatchGenerationOf(conversationId) {
  if (!conversationId) return 0;
  return DISPATCH_GENERATION.get(conversationId) || 0;
}

const DISPATCH_GENERATION_LIMIT = 500;

function bumpDispatchGeneration(conversationId) {
  if (!conversationId) return;
  const next = dispatchGenerationOf(conversationId) + 1;
  // 重新 set 让它排到末尾，下面按插入序淘汰才是真正的 LRU
  DISPATCH_GENERATION.delete(conversationId);
  DISPATCH_GENERATION.set(conversationId, next);
  // 这张表原来只增不减：每 reset 一个新对话就多一项，长跑的服务会一直涨。
  // 淘汰最老的那些是安全的——代际只用来挡"迟到的回调"，而那些对话早就没有
  // 在途派发了，代际归零不会让任何东西写回去。
  while (DISPATCH_GENERATION.size > DISPATCH_GENERATION_LIMIT) {
    const oldest = DISPATCH_GENERATION.keys().next().value;
    if (oldest === undefined || oldest === conversationId) break;
    DISPATCH_GENERATION.delete(oldest);
  }
}

/**
 * 某个账号的凭据或端点变了，它在**所有对话**里的派发会话都要作废。
 *
 * 会话 key 是「对话 + profileId」，而编辑账号时 profileId 不变，所以光靠
 * reset 清当前对话是不够的：别的对话里那条旧 session id 还在，下次派发会拿着
 * 它去 resume——但用的是新 key、新 baseUrl。轻则一直失败，重则把旧账号的
 * 上下文带到新账号甚至另一家厂商的端点上。
 */
export function forgetDispatchSessionsForProfile(profileId) {
  if (!profileId) return 0;
  const suffix = `|${String(profileId).trim()}`;
  let removed = 0;
  for (const key of [...DISPATCH_SESSIONS.keys()]) {
    if (key.endsWith(suffix)) {
      DISPATCH_SESSIONS.delete(key);
      removed++;
      // 该对话的代际一并推进，挡住这次派发迟到的 onSession 回填。
      // 取第一段而不是去掉后缀：子任务会话的 key 中间还夹着一段 subtask:<id>
      bumpDispatchGeneration(key.split("|")[0]);
    }
  }
  for (const conv of readHistory()) {
    for (const [id, saved] of Object.entries(conv.subtaskSessions || {})) {
      if (saved?.profileId !== profileId) continue;
      delete conv.subtaskSessions[id];
      dirtyConversationIds.add(conv.id);
      bumpDispatchGeneration(conv.id);
    }
  }
  if (dirtyConversationIds.size) persistHistoryImmediate();
  return removed;
}

export function forgetDispatchSessions(conversationId) {
  if (!conversationId) return;
  const prefix = `${String(conversationId).trim()}|`;
  for (const key of [...DISPATCH_SESSIONS.keys()]) {
    if (key.startsWith(prefix)) DISPATCH_SESSIONS.delete(key);
  }
  const conv = readHistory().find(item => item.id === conversationId);
  if (conv?.subtaskSessions) {
    delete conv.subtaskSessions;
    dirtyConversationIds.add(conversationId);
    persistHistoryImmediate();
  }
  // 还在跑的那些派发之后会回调 onSession，代际一变它们就写不回来了
  bumpDispatchGeneration(String(conversationId).trim());
}

// ── 子任务追问 ─────────────────────────────────────────────────────────────
// 用户在子任务页里接着跟某个子 agent 说话。续接的是这个子任务自己的会话，不是
// 「对话 + 厂商」那一条：同一个对话里派给 Codex 的两件事各说各的，互不串台。
// 会话 key 夹在 DISPATCH_SESSIONS 里（对话|subtask:<id>|账号），对话重置、删除、
// 账号凭据变更时跟着已有的清理逻辑一起失效。
function subtaskSessionScope(conversationId, subtaskId) {
  return `${String(conversationId || "").trim()}|subtask:${String(subtaskId || "").trim()}`;
}

export function rememberSubtaskSession(conversationId, subtaskId, profileId, sessionId) {
  if (!conversationId || !subtaskId) return;
  rememberDispatchSession(subtaskSessionScope(conversationId, subtaskId), profileId, sessionId);
  const conv = readHistory().find(item => item.id === conversationId);
  const profile = readProfiles().profiles.find(item => item.id === profileId);
  if (!conv || !profile || deletedHistoryConversationIds.has(conversationId)) return;
  conv.subtaskSessions ||= {};
  conv.subtaskSessions[subtaskId] = { profileId, sessionId, fingerprint: subtaskProfileFingerprint(profile) };
  dirtyConversationIds.add(conversationId);
  persistHistoryImmediate();
}

export function recallSubtaskSession(conversationId, subtaskId, profileId) {
  if (!conversationId || !subtaskId) return null;
  const inMemory = recallDispatchSession(subtaskSessionScope(conversationId, subtaskId), profileId);
  if (inMemory) return inMemory;
  const saved = readHistory().find(item => item.id === conversationId)?.subtaskSessions?.[subtaskId];
  const profile = readProfiles().profiles.find(item => item.id === profileId);
  if (!saved || !profile || saved.profileId !== profileId || saved.fingerprint !== subtaskProfileFingerprint(profile)) return null;
  return typeof saved.sessionId === "string" ? saved.sessionId : null;
}

function subtaskProfileFingerprint(profile) {
  return crypto.createHash("sha256").update(JSON.stringify([
    profile.id, profile.provider, profile.apiKey || "", profile.baseUrl || "",
    profile.opusModel || "", profile.sonnetModel || "", profile.haikuModel || "",
  ])).digest("hex");
}

function forgetPersistedSubtaskSession(conversationId, subtaskId, expectedSessionId = null) {
  const conv = readHistory().find(item => item.id === conversationId);
  const saved = conv?.subtaskSessions?.[subtaskId];
  if (!saved || (expectedSessionId && saved.sessionId !== expectedSessionId)) return;
  delete conv.subtaskSessions[subtaskId];
  dirtyConversationIds.add(conversationId);
  persistHistoryImmediate();
}

const SUBTASK_BRIEF_MAX_CHARS = 4000;
const SUBTASK_OUTPUT_MAX_CHARS = 8000;
const SUBTASK_THREAD_MAX_ENTRIES = 12;
const SUBTASK_THREAD_ENTRY_MAX_CHARS = 2000;

function clipSubtaskText(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max)}…（后面省略 ${text.length - max} 字）` : text;
}

/**
 * 追问时对方没有能续接的会话（Claude 子 agent 跑完即结束、进程重启过、换了账号），
 * 就把这个子任务的来龙去脉写进 prompt，相当于带着它的产出重新派一个。
 * 能续接时原样发——对方记得，再塞一遍只会让它以为要重做。
 */
export function subtaskFollowupPrompt({ text, brief = "", output = "", thread = [], resumed = false } = {}) {
  const message = String(text ?? "").trim();
  if (resumed) return message;
  const parts = [
    "你在接着处理一个之前做过的子任务。下面是它的原始任务、当时的产出和之后的追问，仅供延续上下文；"
      + "工作目录里的文件可能已经被改过，需要时请重新读取。不要重做原始任务，请回应末尾的最新消息。",
  ];
  if (String(brief).trim()) parts.push(`<original_task>\n${clipSubtaskText(brief, SUBTASK_BRIEF_MAX_CHARS)}\n</original_task>`);
  if (String(output).trim()) parts.push(`<previous_output>\n${clipSubtaskText(output, SUBTASK_OUTPUT_MAX_CHARS)}\n</previous_output>`);
  const entries = (Array.isArray(thread) ? thread : [])
    .filter(entry => (entry?.role === "user" || entry?.role === "assistant") && String(entry.text ?? "").trim())
    .slice(-SUBTASK_THREAD_MAX_ENTRIES)
    .map(entry => `${entry.role === "user" ? "用户" : "你"}：${clipSubtaskText(entry.text, SUBTASK_THREAD_ENTRY_MAX_CHARS)}`);
  if (entries.length) parts.push(`<follow_ups>\n${entries.join("\n\n")}\n</follow_ups>`);
  parts.push(`最新消息：\n${message}`);
  return parts.join("\n\n");
}

/**
 * 用户删掉一个对话：把它在内存里的一切收尾干净。
 *
 * 只删磁盘不通知 SessionRegistry 的话，它的 ConversationSession 连同底下那个
 * SDK 子进程要一直挂到 tracked 数超过 maxTracked 才轮得到被回收——删了五个
 * 对话，五个子进程照样在跑，用户看不见也停不掉。
 */
function disposeConversationState(conversationId) {
  const id = historyIdOrNull(conversationId);
  if (!id) return;
  // 顺序要紧：先掐派出去的子进程和这一轮，再丢状态。反过来的话 drop 之后
  // 就找不到那个 session，abortCtrl 也就没人去 abort 了。
  ACTIVE_DISPATCH_ABORTS.abortConversation(id);
  abortSubtaskFollowups(id);
  forgetDispatchSessions(id);
  const target = sessions.peek(id);
  if (target) {
    agentContext.run({ conversationId: id }, () => {
      target.claudeTurnEpoch += 1;
      target.activeHistoryTurnOpen = false;
      target.activeHistoryConversationId = null;
      target.activeHistoryTurnConversationId = null;
      target.activeAssistantHistoryMessage = null;
      clearAllSteering("conversation_deleted", id);
      clearPendingAskUserQuestion("conversation deleted");
    });
  }
  if (target?.abortCtrl) {
    const activeAbort = target.abortCtrl;
    target.abortCtrl = null;
    try { activeAbort.abort(); } catch { /* 已经停了就算了 */ }
  }
  sessions.drop(id);
  clearConversationEventState(id);
  deliverSessionsSnapshot();
}

// 同一原生会话可能同时被主对话派发和子任务页引用，按厂商账号 + 会话 ID
// 做写入保护，不能只靠各自的 UI 队列。
const DISPATCH_SESSION_WRITERS = new Set();

async function executeProviderDispatch({
  provider,
  task,
  cwd,
  permissionMode,
  profileData = readProfiles(),
  abortController = null,
  onStep = null,   // (name, input) => void：子 agent 每次调工具时回调，供前端画步骤流
  resumeSessionId = null,  // 有值就接着这个会话往下说，对方记得上一轮
  // (sessionId) => void：会话 id 一拿到就回调，不等本轮成功。
  // 用户中断时对方已经建立了上下文，这个 id 仍然有效，丢掉就白费了。
  onSession = null,
  // 子任务页里选的模型。只在同一家里换，所以不改账号，只改这一次用哪个模型
  model: requestedModel = null,
}) {
  const targetProfile = resolveDispatchProfile(profileData, provider);
  if (!targetProfile) throw new Error(unavailableProviderMessage(profileData, provider));
  if (targetProfile.provider === "codex" && !isCodexAuthAvailable()) {
    throw new Error(`${targetProfile.name} 尚未登录，请先打开 Codex 客户端或运行 codex login。`);
  }
  if (targetProfile.provider === "antigravity" && !isAgyAuthAvailable()) {
    throw new Error(`${targetProfile.name} 尚未就绪，请先安装 Antigravity CLI 并运行 agy 登录 Google 账号。`);
  }
  if (!isSubscriptionProvider(targetProfile.provider) && !targetProfile.apiKey) {
    throw new Error(`${targetProfile.name} 的 API Key 还没有配置。`);
  }

  const selectedModel = resolveDispatchModel(targetProfile, typeof requestedModel === "string" ? requestedModel.trim() : null);
  const model = targetProfile.provider === "antigravity" ? agyProvider.upgradeLegacyModel(selectedModel) : selectedModel;
  const controller = abortController || new AbortController();
  let output = "";
  // 本轮结束后回传给调用方，让它记住以便下一轮续接
  let sessionId = null;
  // 对方是否在这一轮真的把会话接上了。用来区分两种失败：resume 的 id 已经失效
  // （对方压根没认这条会话，该丢掉），还是接上之后跑到一半才出错（thread 是好的，
  // 丢掉就白白浪费了它已经建立的上下文）。
  let sessionEstablished = false;
  const heldSessionKeys = new Set();
  const claimSession = (id) => {
    if (!id) return;
    const key = JSON.stringify([targetProfile.id, id]);
    if (heldSessionKeys.has(key)) return;
    if (DISPATCH_SESSION_WRITERS.has(key)) {
      const error = new Error("这个厂商会话正在处理另一条消息，请等它完成后重试。");
      error.dispatchSessionEstablished = true;
      throw error;
    }
    DISPATCH_SESSION_WRITERS.add(key);
    heldSessionKeys.add(key);
  };
  const noteSession = (id, { fromVendor = false } = {}) => {
    if (fromVendor) sessionEstablished = true;
    if (!id || id === sessionId) return;
    claimSession(id);
    sessionId = id;
    if (onSession) {
      try { onSession(id); } catch { /* 记录失败不该影响派发本身 */ }
    }
  };
  const tagError = (error) => {
    if (error && typeof error === "object") {
      try { error.dispatchSessionEstablished = error.dispatchSessionEstablished === true || sessionEstablished; } catch { /* 冻结对象就算了 */ }
    }
    return error;
  };

  try {
  claimSession(resumeSessionId);
  if (targetProfile.provider === "codex") {
    const codex = new Codex(CODEX_CLIENT_OPTIONS);
    const threadOptions = {
      workingDirectory: cwd,
      approvalPolicy: "never",
      sandboxMode: codexSandboxMode(permissionMode),
      modelReasoningEffort: "medium",
      ...(model ? { model } : {}),
    };
    // resumeThread 拿到的是同一条 thread，历史还在；id 失效时 SDK 会抛错，
    // 这里不兜底重开——静默换成新会话会让用户以为对方记得，其实已经忘了
    const thread = resumeSessionId
      ? codex.resumeThread(resumeSessionId, threadOptions)
      : codex.startThread(threadOptions);
    // 续接时 id 是我们自己传进去的，立刻就有；新建线程则要等 thread.started
    // 事件才拿得到——SDK 里 thread.id 的注释写明「Populated after the first
    // turn starts」，在这儿读永远是 null
    noteSession(resumeSessionId || thread.id || null);
    const { events } = await thread.runStreamed(task, { signal: controller.signal });
    const answerParts = [];
    const reportedSteps = new Set();
    for await (const event of events) {
      // 新建线程唯一能拿到 id 的时机，错过它中断就白跑一趟。
      // 收到这个事件也说明对方认了这条会话（续接时同理）
      if (event.type === "thread.started") noteSession(event.thread_id, { fromVendor: true });
      // 工具动作实时抛给前端，否则卡片只能一直显示"等待子任务的第一个动作"
      if (onStep && ["item.started", "item.completed"].includes(event.type) && event.item && event.item.type !== "agent_message"
          && (event.item.id == null || !reportedSteps.has(event.item.id))) {
        if (event.item.id != null) reportedSteps.add(event.item.id);
        try { onStep(codexToolName(event.item) || event.item.type, codexToolInput(event.item)); } catch { /* 步骤上报失败不该影响主流程 */ }
      }
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        const text = codexItemText(event.item).trim();
        if (text) answerParts.push(text);
      } else if (event.type === "turn.failed") {
        throw new Error(event.error?.message || `${targetProfile.name} 请求失败`);
      } else if (event.type === "error") {
        throw new Error(event.message || `${targetProfile.name} 请求失败`);
      }
    }
    output = answerParts.join("\n\n").trim();
    noteSession(thread.id || resumeSessionId || null);
  } else if (targetProfile.provider === "antigravity") {
    const reportedSteps = new Set();   // 同一个 step 的 ACTIVE 会来多次
    const run = await runAgy({
      prompt: task,
      cwd,
      model,
      effort: "medium",
      permissionMode,
      resumeConversationId: resumeSessionId,
      signal: controller.signal,
      // init 事件里就有 conversation_id，说明对方已经认了这条会话
      onSession: (id) => noteSession(id, { fromVendor: true }),
      onEvent: (ev) => {
        if (!onStep) return;
        const step = ev?.step_update;
        if (ev.event !== "step_update" || step?.step_type !== "tool" || !["ACTIVE", "DONE"].includes(step.state)) return;
        const key = step.step_index;
        if (key != null && reportedSteps.has(key)) return;
        if (key != null) reportedSteps.add(key);
        try { onStep(agyToolName(step), agyToolInput(step.tool_info)); } catch { /* 步骤上报失败不该影响主流程 */ }
      },
    });
    output = run.text;
    noteSession(run.conversationId || resumeSessionId || null);
  } else {
    // 中转类账号的模型靠环境变量指定；没点名时 buildAgentEnv 自己按账号配置取
    const env = buildAgentEnv(profileData, "medium", requestedModel ? model : null, targetProfile);
    env.PWD = cwd;
    const options = {
      cwd,
      env,
      permissionMode,
      allowDangerouslySkipPermissions: permissionMode === "bypassPermissions",
      abortController: controller,
      includePartialMessages: false,
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
      ...(targetProfile.provider === "claude" && model ? { model } : {}),
    };
    const answerParts = [];
    const generator = query({ prompt: task, options });
    for await (const event of generator) {
      // 子 agent 的工具调用实时上报，前端据此画步骤流
      if (onStep && event.type === "assistant") {
        for (const block of (event.message?.content ?? event.content ?? [])) {
          if (block?.type === "tool_use" || block?.type === "server_tool_use" || block?.type === "mcp_tool_use") {
            try { onStep(block.name, block.input); } catch { /* 步骤上报失败不该影响主流程 */ }
          }
        }
      }
      if (event.type === "assistant") {
        const text = (event.message?.content ?? event.content ?? [])
          .filter(block => block?.type === "text")
          .map(block => block.text)
          .join("")
          .trim();
        if (text) answerParts.push(text);
      } else if (event.type === "system" && event.subtype === "init") {
        // 续接时 SDK 仍会发 init，带的是同一个 session_id。这是最早能拿到 id
        // 的时机，立刻上报，后面中断也不影响已经记下的这一份。
        // 能走到这儿说明会话确实建起来了
        noteSession(event.session_id, { fromVendor: true });
      } else if (event.type === "result") {
        noteSession(event.session_id, { fromVendor: true });
        if (event.subtype !== "success" || event.is_error) {
          throw new Error(event.result || `${targetProfile.name} 请求失败`);
        }
        if (typeof event.result === "string" && event.result.trim()) output = event.result.trim();
      }
    }
    if (!output) output = answerParts.join("\n\n").trim();
  }
  } catch (error) {
    throw tagError(error);
  } finally {
    for (const key of heldSessionKeys) DISPATCH_SESSION_WRITERS.delete(key);
  }

  if (!output) throw new Error(`${targetProfile.name} 没有返回可用的文本结果。`);

  return {
    provider: targetProfile.provider,
    providerName: targetProfile.name,
    profileId: targetProfile.id,
    model,
    output,
    sessionId,
    resumed: Boolean(resumeSessionId),
  };
}

/* 正在跑的子任务追问，按前端给的 requestId 记。刻意不进 ACTIVE_DISPATCH_ABORTS：
   主对话按停止只该停主对话那一轮，子任务页有自己的停止键；对话被重置或删除时
   才一并掐掉（abortSubtaskFollowups）。 */
const SUBTASK_FOLLOWUPS = new Map();
const SUBTASK_ID_MAX_CHARS = 200;

function abortSubtaskFollowups(conversationId) {
  if (!conversationId) return;
  for (const entry of SUBTASK_FOLLOWUPS.values()) {
    if (entry.conversationId !== conversationId) continue;
    try { entry.controller.abort(); } catch { /* 已经停了就算了 */ }
  }
}

function subtaskIdOrNull(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw && raw.length <= SUBTASK_ID_MAX_CHARS && !["__proto__", "constructor", "prototype"].includes(raw) && /^[\w:.-]+$/.test(raw) ? raw : null;
}

function defaultAgySubtaskFollowupModel(conversation, subtaskId, profile) {
  let state;
  for (const saved of Object.values(conversation?.subtaskSnapshots ?? {})) {
    const entries = saved?.snapshot?.state;
    if (!Array.isArray(entries)) continue;
    state = entries.find(entry => Array.isArray(entry) && entry[0] === subtaskId
      && (entry[1]?.profileId || entry[1]?.origin?.profileId) === profile.id)?.[1];
    if (state) break;
  }
  if (typeof state?.followupModel === "string" && state.followupModel.trim()) return state.followupModel.trim();
  const lastReply = conversation?.messages?.findLast(message => message?.role === "assistant"
    && message.subtask?.id === subtaskId && message.via?.profileId === profile.id && message.via.model);
  const originalModel = state?.origin?.model || state?.model || lastReply?.via?.model || dispatchModelForProfile(profile);
  return /^gemini(?:-|$)/i.test(originalModel) ? "gemini-4-hydrogen" : originalModel;
}

function sendSubtaskStatus(conversationId, subtaskId, requestId) {
  const running = SUBTASK_FOLLOWUPS.get(requestId);
  if (running?.conversationId === conversationId && running.subtaskId === subtaskId) {
    deliver({ type: "subtask_started", conversationId, subtaskId, requestId,
      steps: running.steps || [], model: running.model || null, resumed: running.resumed });
    return;
  }
  const conversation = readHistory().find(item => item.id === conversationId);
  const result = conversation?.messages?.find(item => item.id === `${requestId}_reply` && item.subtask?.id === subtaskId);
  const type = result?.status === "complete" ? "subtask_done" : result?.status === "stopped" ? "subtask_stopped" : "subtask_error";
  deliver({ type, conversationId, subtaskId, requestId, output: result?.text || "", model: result?.via?.model || null,
    steps: result?.dispatchSteps || [],
    text: result?.blocks?.find(block => block.type === "codex_error")?.message || "连接中断，无法确认追问是否送达，请检查后重试。" });
}

function isMissingSubtaskSession(error) {
  const text = String(error?.message || error || "");
  return /(?:session|thread|conversation).{0,80}(?:not found|does not exist|unknown|missing)|(?:no|unknown|missing).{0,40}(?:session|thread|conversation)|(?:会话|线程).{0,30}(?:不存在|未找到|找不到)/i.test(text);
}

/**
 * 子任务页发来的一条追问。不占对话的前台回合：主对话可以同时继续，前端保证同一个
 * 子任务一次只有一条在跑。追问和回复都写进这个对话的历史，带 subtask 标记——
 * 主时间线上不显示，但主模型下一轮会通过上下文交接看到（via 里的 subtask 让它们
 * 不会被误当成「对话 + 厂商」那条派发会话已经见过的内容）。
 */
async function runSubtaskFollowup(msg) {
  const conversationId = historyIdOrNull(msg.conversationId);
  const subtaskId = subtaskIdOrNull(msg.subtaskId);
  const requestId = historyIdOrNull(msg.requestId);
  const text = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
  const reply = (event) => deliver({ ...event, conversationId, subtaskId, requestId });
  if (!conversationId || !subtaskId || !requestId || !text) {
    reply({ type: "subtask_error", text: "这条追问缺少对话或子任务信息，没有发出。" });
    return;
  }
  if (deletedHistoryConversationIds.has(conversationId)) return;
  const conversation = readHistory().find(item => item.id === conversationId);
  // 断线重连后前端可能把同一条再发一次
  if (SUBTASK_FOLLOWUPS.has(requestId) || conversation?.messages?.some(item => item.id === requestId)) {
    sendSubtaskStatus(conversationId, subtaskId, requestId);
    return;
  }

  const profileData = readProfiles();
  const profile = resolveDispatchProfile(profileData, msg.profileId);
  if (!profile) {
    reply({ type: "subtask_error", text: unavailableProviderMessage(profileData, msg.profileId) });
    return;
  }
  const requestedModel = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim().slice(0, 200)
    : (profile.provider === "antigravity" ? defaultAgySubtaskFollowupModel(conversation, subtaskId, profile) : null);
  const permissionMode = PERMISSION_MODES.has(msg.permissionMode) ? msg.permissionMode : DEFAULT_PERMISSION_MODE;
  const label = typeof msg.label === "string" ? msg.label.trim().slice(0, 120) : "";
  const subtask = { id: subtaskId, ...(label ? { label } : {}) };
  const scope = subtaskSessionScope(conversationId, subtaskId);
  // 同一子任务必须串行，不能偷偷新建一个会话，否则追问历史会分叉。
  if ([...SUBTASK_FOLLOWUPS.values()].some(entry => entry.conversationId === conversationId && entry.subtaskId === subtaskId)) {
    reply({ type: "subtask_error", text: "这个子任务正在回复，请等它完成后再试。" });
    return;
  }
  let resumeSessionId = recallSubtaskSession(conversationId, subtaskId, profile.id);
  const releaseInflight = markDispatchInflight(scope, profile.id);
  const generation = dispatchGenerationOf(conversationId);
  const controller = new AbortController();
  const steps = [];
  const runState = { conversationId, subtaskId, controller, steps, resumed: Boolean(resumeSessionId) };
  SUBTASK_FOLLOWUPS.set(requestId, runState);
  const route = historyRoute({
    provider: profile.provider,
    profileId: profile.id,
    dispatch: true,
    model: requestedModel || dispatchModelForProfile(profile),
    subtask: subtaskId,
  });
  runState.model = route.model;
  const stillOwned = () => !deletedHistoryConversationIds.has(conversationId)
    && dispatchGenerationOf(conversationId) === generation;

  const conv = ensureHistoryConversation(conversationId, { userText: text });
  if (!conv.messages.some(message => message.id === requestId)) {
    conv.messages.push({
      id: requestId,
      role: "user",
      text,
      cost: null,
      createdAt: new Date().toISOString(),
      via: route,
      subtask,
    });
    conv.date = new Date().toISOString();
    persistHistoryImmediate();
  }
  reply({ type: "subtask_started", resumed: Boolean(resumeSessionId), model: route.model ?? null });

  const recordReply = (fields) => {
    if (!stillOwned()) return;
    const target = ensureHistoryConversation(conversationId);
    target.messages.push({
      id: `${requestId}_reply`,
      role: "assistant",
      cost: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      via: route,
      subtask,
      ...(steps.length ? { dispatchSteps: steps } : {}),
      ...fields,
    });
    target.date = new Date().toISOString();
    persistHistoryImmediate();
  };

  try {
    const execute = () => executeProviderDispatch({
      provider: profile.id,
      task: subtaskFollowupPrompt({
        text,
        brief: msg.brief,
        output: msg.output,
        thread: msg.thread,
        resumed: Boolean(resumeSessionId),
      }),
      cwd: resolveAllowedCwd(msg.cwd),
      permissionMode,
      profileData,
      abortController: controller,
      resumeSessionId,
      model: requestedModel,
      onSession: (id) => {
        if (!stillOwned()) return;
        rememberSubtaskSession(conversationId, subtaskId, profile.id, id);
      },
      onStep: (name, input) => {
        if (!stillOwned()) return;
        const compact = compactToolInput(input);
        steps.push({ name: String(name || "tool"), input: compact });
        reply({ type: "subtask_step", name: String(name || "tool"), input: compact, stepIndex: steps.length - 1 });
      },
    });
    let result;
    try {
      result = await execute();
    } catch (error) {
      // 只有厂商明确表示会话不存在、且尚未建立续接时才安全地带前情重开。
      // 超时、限流、连接中断等不能自动重试：对方可能已经执行过任务。
      if (!resumeSessionId || error?.name === "AbortError" || controller.signal.aborted
          || error?.dispatchSessionEstablished !== false || !isMissingSubtaskSession(error) || !stillOwned()) throw error;
      dropDispatchSession(scope, profile.id, resumeSessionId);
      forgetPersistedSubtaskSession(conversationId, subtaskId, resumeSessionId);
      resumeSessionId = null;
      runState.resumed = false;
      reply({ type: "subtask_started", resumed: false, model: route.model ?? null });
      result = await execute();
    }
    if (controller.signal.aborted) throw Object.assign(new Error("已停止"), { name: "AbortError" });
    if (route.model !== result.model) route.model = result.model;
    recordReply({ text: result.output, blocks: [{ type: "text", text: result.output }], status: "complete" });
    SUBTASK_FOLLOWUPS.delete(requestId);
    releaseInflight();
    reply({
      type: "subtask_done",
      output: result.output,
      provider: result.provider,
      providerName: result.providerName,
      profileId: result.profileId,
      model: result.model,
      resumed: result.resumed,
      steps,
    });
  } catch (error) {
    if (resumeSessionId
      && error?.name !== "AbortError"
      && error?.dispatchSessionEstablished === false
      && isMissingSubtaskSession(error) && stillOwned()) {
      dropDispatchSession(scope, profile.id, resumeSessionId);
      forgetPersistedSubtaskSession(conversationId, subtaskId, resumeSessionId);
    }
    if (error?.name === "AbortError" || controller.signal.aborted) {
      recordReply({ text: "", blocks: [], status: "stopped" });
      SUBTASK_FOLLOWUPS.delete(requestId);
      releaseInflight();
      reply({ type: "subtask_stopped", steps });
    } else {
      const errorText = String(error?.message || error);
      recordReply({ text: "", blocks: [{ type: "codex_error", message: errorText }], status: "error" });
      SUBTASK_FOLLOWUPS.delete(requestId);
      releaseInflight();
      reply({ type: "subtask_error", text: errorText, steps });
    }
  } finally {
    SUBTASK_FOLLOWUPS.delete(requestId);
    releaseInflight();
  }
}

// conversationId 必须由调用方显式传入，不能在工具执行时去读全局的
// activeHistoryConversationId：同一个 builder 也被微信链路和可跨回合存活的
// 后台任务用着，那个全局变量指的是 Web UI 当前正在看的对话，跟它们无关，
// 读到就会把会话记到别人头上。拿不到就传 null——不续接总好过串台。
// getAbortSignal 让派发跟着外层一起取消。executeProviderDispatch 拿不到信号时
// 会自建一个 AbortController，那样外面按停止根本传不进去——子进程会一直跑到
// 自然结束，用户以为停了，其实还在烧钱。传函数而不是信号本身：MCP server 会
// 跨多轮复用，每次调用要拿的是当前这一轮的信号。
function _buildDispatchMcpServer({ cwd, permissionMode, profileData, sendStep = null, conversationId = null, getAbortSignal = null }) {
  // 持久 Query 会跨多轮复用 MCP server；每次调用都重新读取配置，避免用户在
  // 会话中编辑了非当前账号后，派发仍拿着旧 key / 模型 / goodAt。
  const currentProfiles = () => {
    const latest = readProfiles();
    return latest?.profiles?.length ? latest : profileData;
  };
  const dispatchTool = tool(
    "dispatch_to_provider",
    "把一个完整子任务交给另一个已配置厂商的 agent 执行。子 agent 使用当前会话相同的工作目录和文件权限；返回实际厂商、模型与完整输出。",
    {
      provider: z.string().describe("目标厂商的 provider、账号名称或 profile id；先用 list_providers 查看"),
      task: z.string().describe("交给目标 agent 的完整、可独立执行的任务描述"),
      reason: z.string().optional().describe("为什么选择该厂商；会展示给用户"),
    },
    async ({ provider, task, reason }) => {
      try {
        const profiles = currentProfiles();
        // 跟 ">厂商" 手动路径保持同样的续接行为，否则同一个厂商在两条路径下
        // 记不记得上一轮会不一致，用户无从预期
        const convId = conversationId;
        const targetProfile = resolveDispatchProfile(profiles, provider);
        const profileId = targetProfile?.id || null;
        const canResume = Boolean(convId && profileId) && !isDispatchInflight(convId, profileId);
        const resumeSessionId = canResume ? recallDispatchSession(convId, profileId) : null;
        const releaseInflight = markDispatchInflight(convId, profileId);
        const generation = dispatchGenerationOf(convId);
        // 把外层的取消挂到这次派发上。外层已经停了就不必再发起——直接抛，
        // 免得白开一个几分钟的子进程
        const outerSignal = getAbortSignal ? getAbortSignal() : null;
        if (outerSignal?.aborted) {
          releaseInflight();
          throw Object.assign(new Error("已取消"), { name: "AbortError" });
        }
        const dispatchController = new AbortController();
        const onOuterAbort = () => dispatchController.abort();
        outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
        // 注册进全局表，让停止路径能直接掐掉，不依赖上面那个可能已经陈旧的 signal
        ACTIVE_DISPATCH_ABORTS.add(dispatchController, convId);
        let result;
        try {
          result = await executeProviderDispatch({
            provider,
            task,
            cwd,
            permissionMode,
            profileData: profiles,
            resumeSessionId,
            abortController: dispatchController,
            // 拿到 id 立刻记，中断也不丢。对话已被重置过就别写回去了
            onSession: (id) => {
              if (dispatchGenerationOf(convId) !== generation) return;
              rememberDispatchSession(convId, profileId, id);
            },
            // MCP 工具内部拿不到自己的 tool_use_id，改用 provider+task 前缀做关联键，
            // 前端从 tool_use 的 input 能算出同样的键，据此把步骤挂回对应卡片
            onStep: sendStep
              ? (name, input) => sendStep({ key: dispatchStepKey(provider, task), name, input })
              : null,
          });
        } catch (error) {
          // 只在「对方压根没认这条会话」时丢弃。接上之后才出错的（限流、超时）
          // thread 是好的，丢掉等于白白扔掉它已经建立的上下文。
          // 中断同样要排除：停止往往发生在厂商确认事件之前，那时 established
          // 还是 false，但会话是好的。
          // 代际变了说明这条对话已被重置，那把删除也没意义，交给 reset 处理。
          if (resumeSessionId
            && error?.name !== "AbortError"
            && error?.dispatchSessionEstablished === false
            && dispatchGenerationOf(convId) === generation) {
            dropDispatchSession(convId, profileId, resumeSessionId);
          }
          throw error;
        } finally {
          // 监听器必须摘掉：MCP server 跨多轮复用，外层 signal 活得比这次调用长，
          // 攒着不摘就是内存泄漏
          outerSignal?.removeEventListener("abort", onOuterAbort);
          ACTIVE_DISPATCH_ABORTS.delete(dispatchController);
          releaseInflight();
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, reason: reason || null, ...result }),
          }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: String(error?.message || error) }],
        };
      }
    },
  );

  const listProvidersTool = tool(
    "list_providers",
    "列出当前可以派发的厂商、实际派发模型和各自擅长的任务。选择跨厂商子 agent 前先参考此列表。",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(listDispatchProviders(currentProfiles())) }],
    }),
  );

  return createSdkMcpServer({
    name: "provider-dispatch",
    instructions: "需要让另一个厂商独立完成子任务时，先用 list_providers 了解能力，再用 dispatch_to_provider 派发。必须把完整任务上下文写入 task，并把返回结果整合进当前回复。",
    tools: [dispatchTool, listProvidersTool],
    alwaysLoad: true,
  });
}

function _buildOrchestratorMcpServer({ parentConversationId = STRATEGIST_CONVERSATION_ID, cwd = DEFAULT_CWD, profileData = null }) {
  const dispatchTaskTool = tool(
    "dispatch_task",
    "异步派发一个后台执行工单给独立的执行专员（Worker）。调用后会立即返回 ticketId，不阻塞主对话；执行专员会在后台独立完成并自动回报结果。",
    {
      title: z.string().describe("简短任务标题（8~24字），展示在任务卡片上"),
      goal: z.string().describe("清晰的一句话核心目标"),
      brief: z.string().describe("给执行专员的完整、自包含任务说明（背景、具体步骤、约束与风格要求）"),
      contextFiles: z.array(z.string()).optional().describe("建议执行专员先阅读的笔记或文件路径列表"),
      writeScope: z.array(z.string()).optional().describe("可选：允许修改或新建的目录/文件路径（不填则默认允许写入非系统保护目录）"),
      cwd: z.string().optional().describe("可选：任务工作目录的绝对路径（如其他代码仓库、桌面或视频素材目录；不填则默认当前 Vault）"),
      acceptanceCriteria: z.array(z.string()).optional().describe("可核对的验收标准清单"),
      provider: z.string().optional().describe("可选：指定厂商、账号名称或 profile id（可先调 list_providers 查看）"),
      model: z.string().optional().describe("仅在用户明确指定模型时填写；留空则使用执行账号当前的均衡派单模型"),
      specialistId: z.string().optional().describe("可选：指派给 .inkfellow/agents/ 下的常驻专岗 ID"),
      allowBash: z.boolean().optional().describe("可选：是否允许执行命令行（写代码、剪视频、操作电脑、网页发布、跑脚本时设为 true）"),
      allowExternalAction: z.boolean().optional().describe("可选：是否允许调用已配置的外部 MCP 工具（默认 false）"),
      maxTurns: z.number().int().min(1).max(100).optional().describe("工具执行回合上限"),
    },
    async (args) => {
      try {
        const result = await dispatchConfiguredTicket(args, { parentConversationId, cwd, profiles: profileData });
        return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: String(error?.message || error) }] };
      }
    },
  );

  const listTicketsTool = tool(
    "list_tickets",
    "查看当前所有后台工单的精简状态盘面（含需拍板、进行中、排队中、已完成）以及可用常驻专岗。",
    {
      status: z.string().optional().describe("可选按状态过滤：queued / running / needs_attention / completed / failed / stopped / interrupted"),
      limit: z.number().optional().describe("最多返回条数，默认 20"),
    },
    async ({ status, limit }) => {
      const result = orchestrator.listTickets({
        status: status || null,
        parentConversationId,
        limit: limit || 20,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  const inspectTicketTool = tool(
    "inspect_ticket",
    "查看某张工单的压缩状态报告、改动文件清单与最近执行步骤（不会灌入全量原始日志）。",
    {
      ticketId: z.string().describe("工单编号（tk_...）"),
    },
    async ({ ticketId }) => {
      const result = orchestrator.inspectTicket(ticketId);
      return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  const recallTicketDetailTool = tool(
    "recall_ticket_detail",
    "链式召回（Chain of Recall）：仅当需要核对某张工单的具体过程细节时，按工单 ID 分页读取执行专员的对话片段。",
    {
      ticketId: z.string().describe("工单编号（tk_...）"),
      offset: z.number().optional().describe("消息起始偏移，默认 0"),
      limit: z.number().optional().describe("读取条数，默认 6，最多 12"),
    },
    async ({ ticketId, offset, limit }) => {
      const result = orchestrator.recallTicketDetail(ticketId, { offset, limit });
      return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  const messageTicketTool = tool(
    "message_ticket",
    "向指定工单的执行专员发送补充要求、方向纠偏或返工指令（运行中直接插话，已完成则续接返工）。",
    {
      ticketId: z.string().describe("工单编号（tk_...）"),
      instruction: z.string().describe("给执行专员的新指令或返工要求"),
    },
    async ({ ticketId, instruction }) => {
      const result = await orchestrator.messageTicket(ticketId, instruction, { fromUser: false });
      return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  const stopTicketTool = tool(
    "stop_ticket",
    "立即中止某张正在运行或排队的后台工单。",
    {
      ticketId: z.string().describe("工单编号（tk_...）"),
    },
    async ({ ticketId }) => {
      const result = await orchestrator.stopTicket(ticketId);
      return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  const listProvidersTool = tool(
    "list_providers",
    "查看当前所有已配置的 AI 账号、模型与擅长领域，便于派单时择优分配。",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(listDispatchProviders(readProfiles())) }],
    }),
  );

  return createSdkMcpServer({
    name: "orchestrator",
    instructions: STRATEGIST_SYSTEM_PROMPT,
    tools: [
      dispatchTaskTool,
      listTicketsTool,
      inspectTicketTool,
      recallTicketDetailTool,
      messageTicketTool,
      stopTicketTool,
      listProvidersTool,
    ],
    alwaysLoad: true,
  });
}

function _buildSchedulerMcpServer({ sourceChannel, sourcePeer, defaultOutputs = [] }) {
  const isCurrentJob = job => job.sourceChannel === sourceChannel && job.sourcePeer === sourcePeer;

  const getScheduleTimeTool = tool(
    "get_schedule_time",
    "读取当前时间与 Unix 毫秒时间戳，以计算一次性定时任务的触发时间",
    {},
    async () => ({ content: [{ type: "text", text: JSON.stringify(currentScheduleTime()) }] })
  );

  const createScheduleTool = tool(
    "create_schedule",
    "创建定时任务（循环或一次性）。sourceChannel 和 sourcePeer 由系统固定注入，不需要传入。",
    {
      kind: z.enum(["once", "cron"]).describe("once=一次性任务，cron=循环任务"),
      description: z.string().describe("任务的简短描述，如：每天提醒喝水"),
      taskPrompt: z.string().describe("任务触发时发给 Agent 的完整执行指令"),
      cronExpr: z.string().optional().describe("cron 表达式，kind=cron 时必填，如 '0 9 * * *'（Asia/Shanghai）"),
      runAtMs: z.number().optional().describe("未来触发时间的 Unix 毫秒时间戳，kind=once 时必填，可用 get_schedule_time 读取当前时间"),
      timezone: z.string().optional().describe("时区，默认 Asia/Shanghai"),
    },
    async ({ kind, description, taskPrompt, cronExpr, runAtMs, timezone }) => {
      try {
        let job;
        const common = {
          description,
          prompt: taskPrompt,
          outputs: defaultOutputs,
          sourceChannel,
          sourcePeer,
        };
        if (kind === "cron") {
          job = scheduler.createJob({ ...common, cronExpr, timezone: timezone || "Asia/Shanghai" });
        } else {
          job = scheduler.createOnceJob({ ...common, runAtMs });
        }
        const runTime = job.runAtMs
          ? new Date(job.runAtMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })
          : `cron: ${job.cronExpr}`;
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, id: job.id, description: job.description, scheduledAt: runTime }) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `创建定时任务失败：${err.message}` }] };
      }
    }
  );

  const listSchedulesTool = tool(
    "list_schedules",
    "列出当前用户的所有定时任务",
    {},
    async () => {
      const jobs = scheduler.listJobs().filter(isCurrentJob);
      const summary = jobs.map(j => ({ id: j.id, description: j.description, cronExpr: j.cronExpr || null, runAtMs: j.runAtMs || null, enabled: j.enabled }));
      return { content: [{ type: "text", text: JSON.stringify(summary) }] };
    }
  );

  const deleteScheduleTool = tool(
    "delete_schedule",
    "删除指定 ID 的定时任务",
    { id: z.string().describe("要删除的任务 ID（从 list_schedules 获取）") },
    async ({ id }) => {
      const job = scheduler.listJobs().find(j => j.id === id);
      if (!job || !isCurrentJob(job)) {
        return { isError: true, content: [{ type: "text", text: "未找到当前用户可删除的定时任务" }] };
      }
      const ok = scheduler.deleteJob(id);
      return { content: [{ type: "text", text: JSON.stringify({ ok, id }) }] };
    }
  );

  const toggleScheduleTool = tool(
    "toggle_schedule",
    "暂停或恢复指定 ID 的定时任务",
    {
      id: z.string().describe("要暂停或恢复的任务 ID（从 list_schedules 获取）"),
      enabled: z.boolean().describe("true=恢复任务，false=暂停任务"),
    },
    async ({ id, enabled }) => {
      const job = scheduler.listJobs().find(j => j.id === id);
      if (!job || !isCurrentJob(job)) {
        return { isError: true, content: [{ type: "text", text: "未找到当前用户可操作的定时任务" }] };
      }
      const ok = scheduler.toggleJob(id, enabled);
      return { content: [{ type: "text", text: JSON.stringify({ ok, id, enabled }) }] };
    }
  );

  return createSdkMcpServer({
    name: "scheduler",
    instructions: INKFELLOW_SCHEDULER_PROMPT,
    tools: [createScheduleTool, getScheduleTimeTool, listSchedulesTool, deleteScheduleTool, toggleScheduleTool],
    alwaysLoad: true,
  });
}

function buildWechatInlineImages(mediaFiles = []) {
  const images = [];
  for (const file of mediaFiles) {
    if (file?.kind !== "image" || !file.path) continue;
    try {
      const buf = readFileSync(file.path);
      if (buf.length > WECHAT_MAX_INLINE_IMAGE_BYTES) continue;
      images.push({
        data: buf.toString("base64"),
        mediaType: file.mime || "image/jpeg",
      });
    } catch { /* fallback to path summary in prompt */ }
  }
  return images;
}

function formatDispatchedTicketsForWechat(dispatched = []) {
  if (!dispatched.length) return "";
  const lines = [`已派出 ${dispatched.length} 个后台任务：`];
  dispatched.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.title || item.ticketId}${item.status === "queued" ? "（排队中）" : "（执行中）"}`);
  });
  lines.push("完成后会自动在微信汇报进度。");
  return lines.join("\n");
}

function resolveStrategistRuntimeConfig() {
  const strategistConv = readHistory().find((c) => c.id === STRATEGIST_CONVERSATION_ID);
  const profiles = readProfiles();
  const active = getActiveProfile(profiles);
  const savedProfile = strategistConv?.profileId
    ? profiles.profiles.find((p) => p.id === strategistConv.profileId)
    : null;
  const chosen = savedProfile || active;
  return {
    profileId: chosen?.id,
    model: savedProfile ? (strategistConv?.model || undefined) : undefined,
    effort: savedProfile ? (strategistConv?.effort || undefined) : undefined,
  };
}

const STRATEGIST_AUTO_COMPACT_TURNS = Math.max(2, Number(process.env.STRATEGIST_AUTO_COMPACT_TURNS) || 36);
const STRATEGIST_AUTO_COMPACT_TOKENS = Math.max(1000, Number(process.env.STRATEGIST_AUTO_COMPACT_TOKENS) || 120_000);
const STRATEGIST_AUTO_COMPACT_COOLDOWN_MS = Math.max(0, Number(process.env.STRATEGIST_AUTO_COMPACT_COOLDOWN_MS ?? 120_000));
let strategistCompacting = false;
let lastStrategistAutoCompactAt = 0;

function getStrategistContextStatus() {
  const conv = readHistory().find(item => item.id === STRATEGIST_CONVERSATION_ID);
  const resetIdx = Number(conv?.contextResetIndex) || 0;
  const windowMsgs = (conv?.messages || []).slice(resetIdx).filter(m => m && (m.role === "user" || m.role === "assistant"));
  // 后台工单自动汇报唤醒（[后台工单系统自动汇报]）不计入用户主动对话轮数，避免多任务并发完成时虚增轮数过早触发重置
  const turnsSinceReset = windowMsgs.filter(m => m.role === "user" && !isInternalStrategistReportPrompt(m.text)).length;
  const messagesSinceReset = windowMsgs.length;
  const charsSinceReset = windowMsgs.reduce((sum, m) => sum + summarizeStrategistMessageForMemory(m).length, 0);
  const estimatedTokens = Math.round(charsSinceReset * 0.65);
  const target = sessions.peek(STRATEGIST_CONVERSATION_ID);
  const reportedTokens = Number(target?.lastInputTokens) || 0;
  const lastInputTokens = Math.max(reportedTokens, estimatedTokens);
  const turnRatio = turnsSinceReset / STRATEGIST_AUTO_COMPACT_TURNS;
  const tokenRatio = lastInputTokens / STRATEGIST_AUTO_COMPACT_TOKENS;
  const ratio = Math.min(1, Math.max(turnRatio, tokenRatio));
  const level = ratio >= 0.85 ? "high" : ratio >= 0.65 ? "warn" : "normal";
  return {
    turnsSinceReset,
    messagesSinceReset,
    lastInputTokens,
    thresholdTurns: STRATEGIST_AUTO_COMPACT_TURNS,
    thresholdTokens: STRATEGIST_AUTO_COMPACT_TOKENS,
    ratio: Number(ratio.toFixed(3)),
    level,
  };
}

function pickSummaryApiProfile() {
  const data = readProfiles();
  const strategistCfg = resolveStrategistRuntimeConfig();
  const candidates = [];
  if (strategistCfg.profileId) {
    const own = data.profiles.find(p => p.id === strategistCfg.profileId);
    if (own) candidates.push(own);
  }
  for (const p of data.profiles || []) {
    if (!candidates.includes(p)) candidates.push(p);
  }
  return candidates.find(p => p && !isSubscriptionProvider(p.provider) && p.apiKey && (p.baseUrl || p.provider === "anthropic")) || null;
}

async function synthesizeStrategistMemoryWithAI(windowMessages, existingMemory, activeTickets) {
  if (process.env.INKFELLOW_AI_COMPACT === "0" || windowMessages.length < 4) return null;
  const profile = pickSummaryApiProfile();
  if (!profile) return null;

  const transcript = windowMessages
    .map(m => ({ role: m.role, text: summarizeStrategistMessageForMemory(m) }))
    .filter(m => m.text)
    .slice(-40)
    .map(m => `${m.role === "user" ? "用户" : "Fellow"}：${m.text.replace(/\s+/g, " ").trim().slice(0, 320)}`)
    .join("\n");
  if (!transcript) return null;
  const activeLines = (activeTickets || [])
    .slice(0, 10)
    .map(t => `- [${t.status}] ${t.id}「${t.title}」`)
    .join("\n");

  const promptText = [
    "你是个人 AI 秘书 Fellow 的记忆整理器。请把「旧长期记忆」与「近期新增对话」融合去重，输出一份精炼、准确、可直接注入下一轮上下文的中文 Markdown 长期工作记忆（总字数控制在 1200 字以内，不要编造信息，不要输出多余寒暄）：",
    "",
    "必须只包含以下 3 个小节（没有内容的小节可省略）：",
    "### 长期偏好与约束",
    "### 正在推进的事项",
    "### 关键决策与结论",
    "",
    existingMemory ? `【旧长期记忆】\n${existingMemory.slice(0, 3000)}\n` : "",
    activeLines ? `【当前活跃后台任务】\n${activeLines}\n` : "",
    `【近期新增对话】\n${transcript.slice(0, 9000)}`,
  ].filter(Boolean).join("\n");

  try {
    const isAnthropicApi = profile.provider === "anthropic" || /anthropic/i.test(String(profile.baseUrl || ""));
    // normalizeProfile 使用 haikuModel / sonnetModel / opusModel 三档字段，优先取轻量档模型
    const model = profile.haikuModel || profile.sonnetModel || profile.opusModel || profile.model
      || (isAnthropicApi ? "claude-haiku-4-5-20251001" : "deepseek-chat");
    if (isAnthropicApi) {
      const base = String(profile.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
      const endpoint = base.endsWith("/v1/messages") ? base : (base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": profile.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 800,
          messages: [{ role: "user", content: promptText }],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = Array.isArray(data?.content)
        ? data.content.filter(b => b?.type === "text").map(b => b.text).join("\n").trim()
        : "";
      return text.length >= 20 ? text : null;
    }

    const base = String(profile.baseUrl || "").replace(/\/+$/, "");
    if (!base) return null;
    const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${profile.apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 800,
        temperature: 0.2,
        messages: [{ role: "user", content: promptText }],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = String(data?.choices?.[0]?.message?.content || "").trim();
    return text.length >= 20 ? text : null;
  } catch (err) {
    console.warn("[Fellow Compact] AI synthesis fallback:", err.message || err);
    return null;
  }
}

async function compactStrategistMemory({ note, auto = false } = {}) {
  const target = sessions.peek(STRATEGIST_CONVERSATION_ID);
  if (foregroundActiveFor(target) || strategistCompacting) {
    return { ok: false, statusCode: 409, error: "请等 Fellow 当前回复完成后再整理记忆" };
  }
  strategistCompacting = true;
  try {
    const conv = readHistory().find(item => item.id === STRATEGIST_CONVERSATION_ID);
    const resetIdx = Number(conv?.contextResetIndex) || 0;
    const windowMessages = (conv?.messages || [])
      .slice(resetIdx)
      .filter(m => m && (m.role === "user" || m.role === "assistant"));
    const turnsCount = windowMessages.filter(m => m.role === "user").length;
    const activeTickets = ticketStore.list({ parentConversationId: STRATEGIST_CONVERSATION_ID, archived: "active", limit: 12 });

    let file;
    let mode = "note";
    if (note) {
      file = appendStrategistMemory(DEFAULT_CWD, note);
    } else {
      const existingMemory = readStrategistMemory(DEFAULT_CWD);
      const aiSummary = await synthesizeStrategistMemoryWithAI(windowMessages, existingMemory, activeTickets);
      if (aiSummary) {
        mode = "ai";
        file = compactStrategistMemoryFile(DEFAULT_CWD, aiSummary, { replaceAll: true });
      } else {
        mode = "structured";
        const fallback = extractStructuredCompactionSummary(windowMessages, activeTickets);
        file = compactStrategistMemoryFile(DEFAULT_CWD, fallback, { replaceAll: false });
      }
    }

    // 异步 AI 摘要期间如果用户刚好发了新消息，已落盘的记忆保留，跳过强行重置以免打断当前回复
    const latestTarget = sessions.peek(STRATEGIST_CONVERSATION_ID);
    if (foregroundActiveFor(latestTarget)) {
      return { ok: false, statusCode: 409, error: "Fellow 正在回复新消息，记忆已沉淀但跳过重置上下文" };
    }

    let divider = null;
    const latestConv = readHistory().find(item => item.id === STRATEGIST_CONVERSATION_ID);
    if (latestConv && (windowMessages.length > 0 || !auto)) {
      divider = {
        id: `ctx_compact_${Date.now()}`,
        role: "system",
        kind: "context_compact",
        auto: Boolean(auto),
        mode,
        text: auto
          ? `已自动整理记忆（归纳 ${turnsCount} 轮对话）并开启新上下文`
          : "已整理记忆并开启新上下文（长期记忆与后台任务均已保留）",
        createdAt: new Date().toISOString(),
      };
      if (!Array.isArray(latestConv.messages)) latestConv.messages = [];
      latestConv.messages.push(divider);
      persistHistoryDeferred();
    }

    dispatchInternalAgentMessage({ reset: true, preserveMessages: true, conversationId: STRATEGIST_CONVERSATION_ID });
    if (latestTarget) {
      latestTarget.lastInputTokens = 0;
      latestTarget.lastStrategistBoardFingerprint = null;
      latestTarget.lastStrategistMemoryFingerprint = null;
    }
    const context = getStrategistContextStatus();
    deliver({
      type: "strategist_compacted",
      conversationId: STRATEGIST_CONVERSATION_ID,
      auto: Boolean(auto),
      mode,
      divider,
      context,
    });
    return { ok: true, memoryFile: file, mode, divider, context };
  } finally {
    strategistCompacting = false;
  }
}

function maybeAutoCompactStrategist(allowAuto = true) {
  const status = getStrategistContextStatus();
  deliver({ type: "strategist_context", conversationId: STRATEGIST_CONVERSATION_ID, ...status });
  if (!allowAuto || strategistCompacting) return;
  const target = sessions.peek(STRATEGIST_CONVERSATION_ID);
  if (foregroundActiveFor(target)) return;
  if ((target?.queuedClientPrompts?.length || 0) > 0) return;
  if (Date.now() - lastStrategistAutoCompactAt < STRATEGIST_AUTO_COMPACT_COOLDOWN_MS) return;
  const reachedTurns = status.turnsSinceReset >= status.thresholdTurns;
  const reachedTokens = status.lastInputTokens >= status.thresholdTokens && status.turnsSinceReset >= 4;
  if (!reachedTurns && !reachedTokens) return;
  lastStrategistAutoCompactAt = Date.now();
  console.log(`[Fellow Compact] Auto-compacting strategist context (turns=${status.turnsSinceReset}, tokens=${status.lastInputTokens})`);
  void compactStrategistMemory({ auto: true }).catch(err => {
    console.warn("[Fellow Compact] Auto-compact failed:", err.message || err);
  });
}

async function processWechatQuery(baseUrl, token, sender, prompt, contextToken, abortSignal, mediaFiles = []) {
  console.log(`[WeChat -> Fellow] routing message from ${sender} to ${STRATEGIST_CONVERSATION_ID}...`);
  const typingInterval = setInterval(() => {
    sendWechatTyping(baseUrl, token, sender, 1, contextToken).catch(() => {});
  }, 6000);
  typingInterval.unref?.();
  try {
    await sendWechatTyping(baseUrl, token, sender, 1, contextToken);
    const runtimeConfig = resolveStrategistRuntimeConfig();
    const images = buildWechatInlineImages(mediaFiles);
    const requestId = `wx_${crypto.randomUUID()}`;

    const turnResult = await new Promise((resolve) => {
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        abortSignal?.removeEventListener("abort", onAbort);
        resolve(payload);
      };
      const onAbort = () => done({ state: "aborted", output: "", error: null, dispatchedTickets: [] });
      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      const receipt = dispatchInternalAgentMessage({
        conversationId: STRATEGIST_CONVERSATION_ID,
        conversationRole: "strategist",
        sourceChannel: "wechat",
        sourcePeer: sender,
        wechatContextToken: contextToken,
        userMessageId: requestId,
        prompt,
        displayText: prompt,
        ...(images.length ? { images } : {}),
        profileId: runtimeConfig.profileId,
        model: runtimeConfig.model,
        effort: runtimeConfig.effort,
        permissionMode: "auto",
        cwd: resolveAllowedCwd(""),
        turnComplete: done,
      });

      if (receipt?.state === "rejected") {
        done({ state: "error", output: "", error: receipt.error || "无法启动 Fellow，请检查模型账号配置。", dispatchedTickets: [] });
      }
    });

    if (abortSignal?.aborted || turnResult.state === "aborted") {
      console.warn("[WeChat -> Fellow] Aborted.");
      return;
    }

    let finalResponse = String(turnResult.output || "").trim();
    if (!finalResponse && turnResult.dispatchedTickets?.length) {
      finalResponse = formatDispatchedTicketsForWechat(turnResult.dispatchedTickets);
    }
    if (!finalResponse && turnResult.state === "error") {
      finalResponse = `⚠️ ${turnResult.error || "助手发生错误，请稍后重试。"}`;
    } else if (!finalResponse && turnResult.state === "stopped") {
      finalResponse = "本轮回复已停止。";
    }

    if (finalResponse) {
      await sendWechatResponseWithMedia(baseUrl, token, sender, finalResponse, contextToken);
      console.log(`[WeChat -> Fellow] Replied to ${sender} (${finalResponse.length} chars).`);
    }
  } catch (outerErr) {
    console.error("[WeChat -> Fellow] Execution crash:", outerErr);
    if (!abortSignal?.aborted) {
      await sendWechatMessage(baseUrl, token, sender, `⚠️ 助手发生错误：${outerErr.message || outerErr}`, contextToken).catch(() => {});
    }
  } finally {
    clearInterval(typingInterval);
    await sendWechatTyping(baseUrl, token, sender, 2, contextToken).catch(() => {});
  }
}

// Automatically spin up WeChat polling at server boot if credentials exist
try {
  migrateDesktopWechatSession();
} catch (err) {
  console.error("[WeChat Boot] Failed to migrate desktop session:", err.message);
}
const savedWechatConfig = readWechatConfig();
if (savedWechatConfig) {
  startWechatPolling(savedWechatConfig.baseUrl, savedWechatConfig.token, readWechatSyncBuffer());
}


// ── Scheduler init ────────────────────────────────────────
async function runScheduledPrompt(job, fullPrompt) {
  const runtimeConfig = resolveStrategistRuntimeConfig();
  const convId = `cron_run_${crypto.randomBytes(6).toString("hex")}`;
  const requestId = `cron_${crypto.randomUUID()}`;
  const timeoutMs = Number.parseInt(process.env.CRON_TIMEOUT_MS || "0", 10) || 0;
  return new Promise((resolve, reject) => {
    const timer = timeoutMs > 0 ? setTimeout(() => reject(new Error("定时任务执行超时")), timeoutMs) : null;
    timer?.unref?.();
    const receipt = dispatchInternalAgentMessage({
      conversationId: convId,
      userMessageId: requestId,
      prompt: fullPrompt,
      displayText: `📅 定时任务：${job.description}`,
      profileId: runtimeConfig.profileId,
      model: runtimeConfig.model,
      effort: runtimeConfig.effort,
      permissionMode: "bypassPermissions",
      cwd: resolveAllowedCwd(""),
      turnComplete: (info) => {
        if (timer) clearTimeout(timer);
        if (info?.state === "error") reject(new Error(info.error || "定时任务执行失败"));
        else resolve(String(info?.output || "").trim());
      },
    });
    if (receipt?.state === "rejected") {
      if (timer) clearTimeout(timer);
      reject(new Error(receipt.error || "无法启动定时任务"));
    }
  });
}

scheduler.init({
  PORT,
  DATA_DIR,
  VAULT_PATH: DEFAULT_CWD,
  readWechatConfig,
  sendWechatMessage,
  sendWechatResponseWithMedia,
  resolveWechatPeerContextToken,
  runScheduledPrompt,
  buildAgentEnv,
  getActiveProfile,
  readProfiles,
  readHistory,
  writeHistory,
  resolveAllowedCwd,
});

// ── Orchestrator init (军师 + 后台工单控制面) ───────────────
const ticketStore = createTicketStore({ dir: join(DATA_DIR, "tickets"), vault: DEFAULT_CWD });
const INTERNAL_AGENT_MESSAGE = Symbol("internalAgentMessage");
const ticketText = z.string().trim().min(1).max(32_000);
const ticketSelector = z.string().trim().min(1).max(250);
const ticketCwd = z.string().trim().min(1).max(2048);
const dispatchTicketSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  goal: ticketText.optional(),
  brief: ticketText.optional(),
  contextFiles: z.array(ticketCwd).max(30).optional(),
  writeScope: z.array(ticketCwd).max(20).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(2048)).max(15).optional(),
  specialistId: ticketSelector.optional(),
  provider: ticketSelector.optional(),
  profileId: ticketSelector.optional(),
  model: ticketSelector.optional(),
  effort: ticketSelector.optional(),
  cwd: ticketCwd.optional(),
  allowBash: z.boolean().optional(),
  allowExternalAction: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(100).optional(),
}).strict().refine(input => input.goal || input.brief, "创建工单需要目标或任务说明");

function validateWorkerExecution(config) {
  const profiles = readProfiles();
  const profile = profiles.profiles.find(item => item.id === config.profileId && !item.hidden);
  if (!profile || profile.provider !== config.provider) throw new Error("工单执行账号已失效或已隐藏，请在现场选择可用账号");
  if (!isSubscriptionProvider(profile.provider) && !profile.apiKey) {
    throw new Error(`${profile.name || profile.provider} 缺少 API Key，请先在账号设置里保存`);
  }
  if (profile.provider === "codex" && !isCodexAuthAvailable()) {
    throw new Error("Codex 尚未登录，请先打开 Codex 客户端或运行 codex login");
  }
  if (profile.provider === "antigravity" && !isAgyAuthAvailable()) {
    throw new Error("Antigravity CLI 尚未就绪，请先安装并登录 agy");
  }
}

function workerConfiguration(args) {
  const profiles = readProfiles();
  const profile = args.dispatchProvider ? resolveDispatchProfile(profiles, args.dispatchProvider)
    : profiles.profiles.find(item => item.id === args.profileId && !item.hidden);
  if (!profile) throw new Error("找不到工单执行账号");
  return {
    profileId: profile.id, profileName: profile.name, provider: profile.provider,
    model: resolveDispatchModel(profile, args.dispatchProvider || !args.model ? null : ticketSelector.parse(args.model)),
    effort: reasoningEffort(args.effort, profile.provider),
  };
}

async function dispatchConfiguredTicket(input, { parentConversationId = STRATEGIST_CONVERSATION_ID, cwd, profiles = readProfiles(), sourceChannel, sourcePeer } = {}) {
  const args = dispatchTicketSchema.parse(input);
  const requestedCwd = args.cwd || cwd || DEFAULT_CWD;
  const specialist = args.specialistId && loadSpecialists(DEFAULT_CWD).find(item => item.id === args.specialistId);
  const selector = args.provider || specialist?.provider;
  const profile = args.profileId ? profiles.profiles.find(item => item.id === args.profileId && !item.hidden)
    : selector ? resolveDispatchProfile(profiles, selector) : getActiveProfile(profiles);
  if (!profile || profile.hidden || (args.profileId && selector && resolveDispatchProfile(profiles, selector)?.id !== profile.id)) {
    throw new Error("找不到指定的工单执行账号");
  }
  const parentCtx = sessions.peek(parentConversationId)?.activeForegroundDeliveryContext || null;
  const resolvedSourceChannel = sourceChannel || parentCtx?.sourceChannel || "desktop";
  const resolvedSourcePeer = sourcePeer || parentCtx?.sourcePeer || null;
  const requestedModel = args.model || specialist?.model;
  if (!requestedModel && profile.provider === "antigravity") void refreshAgyModelCatalog();
  const result = await orchestrator.dispatchTask({
    ...args,
    parentConversationId, cwd: requestedCwd,
    sourceChannel: resolvedSourceChannel,
    sourcePeer: resolvedSourcePeer,
    provider: profile.provider, profileId: profile.id, profileName: profile.name,
    model: resolveDispatchModel(profile, requestedModel),
    effort: reasoningEffort(args.effort, profile.provider),
  });
  if (result?.ok && parentCtx && Array.isArray(parentCtx.dispatchedTickets)) {
    parentCtx.dispatchedTickets.push({
      ticketId: result.ticketId,
      title: args.title || args.goal || result.ticketId,
      status: result.status,
    });
  }
  return result;
}

const orchestrator = createOrchestrator({
  ticketStore,
  defaultCwd: DEFAULT_CWD,
  allowOutsideVault: ALLOW_MACHINE_ACCESS,
  validateExecution: validateWorkerExecution,
  isWorkerAlive: (ticket) => {
    const candidate = sessions.peek(ticket.workerConversationId);
    return Boolean(candidate && sessionIsBusy(candidate));
  },
  launchWorker: async (ticket, { workerSystemPrompt }) => {
    const m = ticket.mandate || {};
    const promptLines = [
      `【工单任务】${ticket.title}`,
      m.goal ? `目标：${m.goal}` : "",
      m.brief ? `\n详细要求：\n${m.brief}` : "",
      m.contextFiles?.length ? `\n参考文件：${m.contextFiles.join("、")}` : "",
      m.writeScope?.length ? `\n允许写入范围：${m.writeScope.join("、")}` : "",
      m.acceptanceCriteria?.length
        ? `\n验收标准：\n${m.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`
        : "",
    ].filter(Boolean);
    return dispatchInternalAgentMessage({
      conversationId: ticket.workerConversationId,
      conversationRole: "worker",
      ticketId: ticket.id,
      workerAttempt: ticket.execution.attempt,
      ticketTitle: ticket.title,
      workerSystemPrompt,
      userMessageId: `wrk_init_${ticket.id}_${ticket.execution?.attempt || 1}`,
      prompt: promptLines.join("\n"),
      displayText: `【Fellow 派发】${ticket.title}\n\n${m.brief || m.goal || ""}`,
      profileId: ticket.execution?.profileId || undefined,
      model: ticket.execution?.model || undefined,
      effort: ticket.execution?.effort || undefined,
      cwd: ticket.execution?.cwd || DEFAULT_CWD,
    });
  },
  messageWorker: async (ticket, instruction, { fromUser, requestId, images, displayText, workerSystemPrompt }) => {
    return dispatchInternalAgentMessage({
      conversationId: ticket.workerConversationId,
      conversationRole: "worker",
      ticketId: ticket.id,
      workerAttempt: ticket.execution.attempt,
      ticketTitle: ticket.title,
      userMessageId: requestId || `wrk_msg_${crypto.randomUUID()}`,
      images,
      workerSystemPrompt,
      prompt: fromUser ? instruction : `【Fellow 补充指令】\n${instruction}`,
      displayText: fromUser ? (displayText || instruction) : `【Fellow 补充指令】${instruction}`,
      profileId: ticket.execution?.profileId || undefined,
      model: ticket.execution?.model || undefined,
      effort: ticket.execution?.effort || undefined,
      cwd: ticket.execution?.cwd || DEFAULT_CWD,
    });
  },
  stopWorker: async (ticket) => {
    return dispatchInternalAgentMessage({
      stop: true,
      workerAttempt: ticket.execution.attempt,
      conversationId: ticket.workerConversationId,
    });
  },
  readWorkerMessages: (workerConversationId) => (
    readHistory().find((c) => c.id === workerConversationId)?.messages || []
  ),
  listProviders: () => listDispatchProviders(readProfiles()),
  notifyClient: (event) => deliver(event),
  wakeStrategist: (parentConversationId, reports, promptText) => {
    if (!promptText) return;
    const runtimeConfig = resolveStrategistRuntimeConfig();
    let strategistSummary = "";
    return new Promise(resolve => {
      const receipt = dispatchInternalAgentMessage({
        conversationId: parentConversationId || STRATEGIST_CONVERSATION_ID,
        conversationRole: "strategist",
        reportReceipt: resolve,
        reportFallbackText: formatTicketReports(reports),
        turnComplete: (info) => {
          if (!info.usedReportFallback) strategistSummary = info.output.trim();
        },
        userMessageId: `report_${crypto.randomUUID()}`,
        prompt: promptText,
        displayText: `📌 后台任务汇报（${reports.map(r => r.title).join("、")}）`,
        profileId: runtimeConfig.profileId,
        model: runtimeConfig.model,
        effort: runtimeConfig.effort,
        permissionMode: "auto",
        cwd: DEFAULT_CWD,
      });
      if (receipt?.state !== "started") resolve(false);
    }).then(confirmed => {
      if (!confirmed) return confirmed;
      const wechatConfig = readWechatConfig();
      if (!wechatConfig?.baseUrl || !wechatConfig?.token) return confirmed;
      const notifyMode = wechatConfig.notifyTicketsMode || DEFAULT_WECHAT_NOTIFY_MODE;
      if (notifyMode === "off") return confirmed;
      try {
        const byPeer = new Map();
        for (const report of reports) {
          const ticket = ticketStore.get(report.ticketId);
          if (!ticket) continue;
          const isWechatOrigin = ticket.sourceChannel === "wechat";
          if (notifyMode === "wechat" && !isWechatOrigin) continue;
          const peer = ticket?.sourcePeer || wechatConfig.lastPeer || wechatConfig.userId;
          if (!peer) continue;
          if (!byPeer.has(peer)) byPeer.set(peer, []);
          byPeer.get(peer).push(report);
        }
        for (const [peer, peerReports] of byPeer.entries()) {
          const useStrategistText = byPeer.size === 1 && peerReports.length === reports.length && strategistSummary;
          const message = useStrategistText ? strategistSummary : formatTicketReports(peerReports);
          if (!message) continue;
          const ctxToken = resolveWechatPeerContextToken(peer, wechatConfig);
          void sendWechatResponseWithMedia(wechatConfig.baseUrl, wechatConfig.token, peer, message, ctxToken)
            .catch(error => console.warn("[Orchestrator] WeChat report failed:", error));
        }
      } catch (error) {
        console.warn("[Orchestrator] WeChat report configuration failed:", error);
      }
      return confirmed;
    });
  },
});
orchestrator.start();

// 长任务轻量心跳：后台任务运行超过 3 分钟后每 4 分钟向微信发一条进度播报，避免远程等待焦虑
const TICKET_HEARTBEAT_INITIAL_MS = Math.max(30_000, Number.parseInt(process.env.TICKET_HEARTBEAT_INITIAL_MS || String(3 * 60_000), 10) || (3 * 60_000));
const TICKET_HEARTBEAT_REPEAT_MS = Math.max(60_000, Number.parseInt(process.env.TICKET_HEARTBEAT_REPEAT_MS || String(4 * 60_000), 10) || (4 * 60_000));
const ticketHeartbeatSentAt = new Map();
const ticketHeartbeatTimer = setInterval(() => {
  const wechatConfig = readWechatConfig();
  if (!wechatConfig?.baseUrl || !wechatConfig?.token) return;
  const notifyMode = wechatConfig.notifyTicketsMode || DEFAULT_WECHAT_NOTIFY_MODE;
  if (notifyMode === "off") return;
  const nowMs = Date.now();
  const running = ticketStore.list({ status: "running", limit: 30 });
  const activeKeys = new Set();
  for (const ticket of running) {
    const key = `${ticket.id}:${ticket.execution?.attempt || 1}`;
    activeKeys.add(key);
    if (notifyMode === "wechat" && ticket.sourceChannel !== "wechat") continue;
    const peer = ticket.sourcePeer || wechatConfig.lastPeer || wechatConfig.userId;
    if (!peer) continue;
    const startedMs = Date.parse(ticket.execution?.startedAt || ticket.createdAt || "") || nowMs;
    const elapsedMs = nowMs - startedMs;
    if (elapsedMs < TICKET_HEARTBEAT_INITIAL_MS) continue;
    const lastSent = ticketHeartbeatSentAt.get(key) || 0;
    if (lastSent && (nowMs - lastSent) < TICKET_HEARTBEAT_REPEAT_MS) continue;
    ticketHeartbeatSentAt.set(key, nowMs);
    const mins = Math.max(1, Math.round(elapsedMs / 60_000));
    const step = ticket.execution?.lastStepLabel ? `，当前：${ticket.execution.lastStepLabel}` : "";
    const msg = `⏳「${ticket.title}」正在后台执行中（已运行约 ${mins} 分钟${step}）`;
    const ctxToken = resolveWechatPeerContextToken(peer, wechatConfig);
    void sendWechatMessage(wechatConfig.baseUrl, wechatConfig.token, peer, msg, ctxToken).catch(() => {});
  }
  for (const key of ticketHeartbeatSentAt.keys()) {
    if (!activeKeys.has(key)) ticketHeartbeatSentAt.delete(key);
  }
}, 60_000);
ticketHeartbeatTimer.unref?.();

// ── HTTP ──────────────────────────────────────────────────
/* 这一页是被 Tauri 主窗口用 iframe 加载的，而 CSP 不会跨源继承给子框架——
   tauri.conf.json 里那份管的是主窗口，管不到这里。模型输出经 marked 渲染后
   进 innerHTML，净化器是第一道防线，这个头是第二道。

   两条刻意放宽的：
   - script-src 留着 'unsafe-inline'，因为全部前端逻辑都内联在 index.html 里；
     真正堵事件属性注入的是 script-src-attr 'none'（页面零内联事件属性）。
   - img-src 放行 http/https：微信登录二维码由 api.qrserver.com 画，模型也会
     贴外链图。代价是模型输出理论上能靠图片 URL 外带信息——要堵这条得先把
     二维码换成本地生成，那是另一件事。
   frame-ancestors 刻意不写：写死了就等于赌 Tauri 主窗口的源，赌错整页白屏。 */
const CHAT_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function hasDesktopApiAccess(req, queryParams) {
  return !DESKTOP_AGENT_TOKEN || req.headers.authorization === `Bearer ${DESKTOP_AGENT_TOKEN}`
    || queryParams.get("token") === DESKTOP_AGENT_TOKEN;
}

const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;

async function serveLocalImage(req, res, source) {
  if (!DESKTOP_AGENT_TOKEN || req.headers.authorization !== `Bearer ${DESKTOP_AGENT_TOKEN}`) {
    res.writeHead(403, { "Cache-Control": "no-store" }).end();
    return;
  }

  try {
    // Marked keeps literal percent signs even when it URI-encodes the rest of the filename.
    let path = (source || "").replace(/%(?![a-f\d]{2})/gi, "%25");
    if (/^file:/i.test(path)) {
      const file = new URL(path);
      if (file.hostname || file.search || file.hash) throw new Error("Invalid file URL");
      path = fileURLToPath(file);
    } else {
      path = decodeURIComponent(path);
    }
    if (/^[\\/]{2}/.test(path)) throw new Error("Network paths are not supported");

    const mime = WECHAT_IMAGE_MIME_BY_EXT[extname(path).toLowerCase()];
    const fromVault = relative(DEFAULT_CWD, resolve(DEFAULT_CWD, path));
    if (!mime || fromVault === ".." || fromVault.startsWith(`..${sep}`) || isAbsolute(fromVault)) {
      throw new Error("Image is outside the vault or has an unsupported extension");
    }
    const root = canonicalPath(DEFAULT_CWD);
    const target = canonicalPath(path, root);
    if (!pathWithin(target, root) || isSystemProtectedPath(target)) throw new Error("Invalid image path");

    const info = await stat(target);
    if (!info.isFile() || info.size > MAX_LOCAL_IMAGE_BYTES) throw new Error("Image exceeds preview limits");
    const image = await readFile(target);
    if (image.length > MAX_LOCAL_IMAGE_BYTES || sniffImageMime(image) !== mime) throw new Error("Invalid image");
    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    res.end(image);
  } catch {
    res.writeHead(404, { "Cache-Control": "no-store" }).end();
  }
}

function sendTicketJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

function readTicketJson(req) {
  const maxBytes = 128 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("请求已中断")));
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks = [];
        reject(Object.assign(new Error("工单请求体过大"), { statusCode: 413 }));
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > maxBytes) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(Object.assign(new Error("无效的 JSON 请求体"), { statusCode: 400 })); }
    });
  });
}

function launchLocalFile(target) {
  const opener = process.platform === "win32" ? "explorer.exe"
    : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [target], { windowsHide: true, stdio: "ignore" });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function handleTicketHttp(req, res, url, method, query) {
  const reply = (status, value) => sendTicketJson(res, status, value);
  if (url === "/api/orchestrator/tickets") {
    if (method === "GET") {
      const archivedParam = query.get("archived");
      const archived = archivedParam === "active" || archivedParam === "only" ? archivedParam : "all";
      return reply(200, orchestrator.listTickets({
        status: query.get("status"), parentConversationId: query.get("parentConversationId"), archived, limit: 200,
      }));
    }
    if (method === "POST") {
      const args = dispatchTicketSchema.parse(await readTicketJson(req));
      try {
        const result = await dispatchConfiguredTicket(args);
        return reply(result.ok ? 200 : 409, result);
      } catch (error) {
        return reply(400, { ok: false, error: error.message });
      }
    }
  }

  if (url === "/api/orchestrator/tickets/archive-completed" && method === "POST") {
    return reply(200, orchestrator.archiveCompletedTickets());
  }

  if (url === "/api/orchestrator/tickets/clear-archived" && method === "POST") {
    return reply(200, orchestrator.clearArchivedTickets());
  }

  if (url === "/api/orchestrator/tickets/clear-completed" && method === "POST") {
    return reply(200, orchestrator.clearCompletedTickets());
  }

  if (url === "/api/orchestrator/artifact/open" && method === "POST") {
    const args = z.object({ path: ticketCwd }).strict().parse(await readTicketJson(req));
    const root = canonicalPath(DEFAULT_CWD);
    let target;
    try { target = canonicalPath(args.path, root); } catch { /* invalid path */ }
    const supported = /\.(?:md|markdown|txt|csv|json|png|jpe?g|gif|webp|bmp|avif|pdf|docx|xlsx|pptx|mp4|mov|mkv|webm|mp3|wav|m4a|flac)$/i;
    const allowedPath = target && !isSystemProtectedPath(target) && (ALLOW_MACHINE_ACCESS || pathWithin(target, root));
    if (!allowedPath || !supported.test(target) || !statSync(target, { throwIfNoEntry: false })?.isFile()) {
      return reply(404, { ok: false, error: "产物不存在、路径受保护或文件类型不支持打开" });
    }
    await launchLocalFile(target);
    return reply(200, { ok: true });
  }

  const match = url.match(/^\/api\/orchestrator\/tickets\/([^/]+)(?:\/(message|stop|retry|recall|config|archive|unarchive))?$/);
  if (match) {
    let id;
    try { id = decodeURIComponent(match[1]); } catch { /* Rejected by the format check below. */ }
    if (!id || !TICKET_ID_PATTERN.test(id)) return reply(400, { ok: false, error: "无效的工单 ID" });
    if (!ticketStore.get(id)) return reply(404, { ok: false, error: "未找到工单" });
    const action = match[2];
    if (method === "GET" && !action) return reply(200, orchestrator.inspectTicket(id));
    if (method === "GET" && action === "recall") return reply(200, orchestrator.recallTicketDetail(id, {
      offset: query.get("offset"), limit: query.get("limit"),
    }));
    if (method === "POST") {
      let result;
      if (action === "message") {
        const args = z.object({ instruction: ticketText.optional(), prompt: ticketText.optional() }).strict()
          .refine(value => Boolean(value.instruction) !== Boolean(value.prompt), "请提供一条补充指令")
          .parse(await readTicketJson(req));
        result = await orchestrator.messageTicket(id, args.instruction || args.prompt, { fromUser: true });
      } else if (action === "config") {
        const args = z.object({ profileId: ticketSelector, model: ticketSelector.nullish(), effort: ticketSelector.nullish() })
          .strict().parse(await readTicketJson(req));
        try {
          result = orchestrator.configureTicket(id, workerConfiguration(args));
        } catch (error) {
          result = { ok: false, error: error.message };
        }
      } else if (action === "stop") result = await orchestrator.stopTicket(id);
      else if (action === "retry") result = await orchestrator.retryTicket(id);
      else if (action === "archive") result = orchestrator.setTicketArchived(id, true);
      else if (action === "unarchive") result = orchestrator.setTicketArchived(id, false);
      if (result) return reply(result.ok ? 200 : 409, result);
    }
  }

  if (url === "/api/orchestrator/strategist/context" && method === "GET") {
    return reply(200, { ok: true, context: getStrategistContextStatus() });
  }

  if (url === "/api/orchestrator/strategist/memory" && method === "GET") {
    const memPath = join(DEFAULT_CWD, ".inkfellow/strategist/MEMORY.md");
    const raw = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
    return reply(200, {
      ok: true,
      content: raw,
      injected: readStrategistMemory(DEFAULT_CWD),
      context: getStrategistContextStatus(),
    });
  }

  if (url === "/api/orchestrator/strategist/memory" && method === "PUT") {
    const args = z.object({ content: z.string().max(16_000) }).strict().parse(await readTicketJson(req));
    const root = canonicalPath(DEFAULT_CWD);
    const memDir = join(root, ".inkfellow/strategist");
    const memFile = canonicalPath(".inkfellow/strategist/MEMORY.md", root);
    mkdirSync(memDir, { recursive: true });
    const clean = args.content.trim();
    const formatted = clean
      ? (clean.startsWith("# ") ? `${clean}\n` : `# Fellow 工作记忆\n\n${clean}\n`)
      : "# Fellow 工作记忆\n";
    writeFileSync(memFile, formatted, "utf8");
    return reply(200, {
      ok: true,
      content: formatted,
      injected: readStrategistMemory(DEFAULT_CWD),
    });
  }

  if (url === "/api/orchestrator/strategist/compact-memory" && method === "POST") {
    const args = z.object({ conversationId: z.literal(STRATEGIST_CONVERSATION_ID).optional(),
      note: z.string().trim().max(3960).optional() }).strict().parse(await readTicketJson(req));
    const result = await compactStrategistMemory({ note: args.note });
    if (!result.ok) return reply(result.statusCode || 409, { ok: false, error: result.error });
    return reply(200, {
      ok: true,
      memoryFile: result.memoryFile,
      mode: result.mode,
      divider: result.divider,
      context: result.context,
    });
  }

  return reply(404, { ok: false, error: "未知的工单接口" });
}

const http = createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  const queryParams = new URLSearchParams((req.url ?? "/").split("?")[1] ?? "");
  const method = req.method?.toUpperCase() ?? "GET";

  // Desktop pages are only usable by the Tauri host that started this sidecar.
  if (
    DESKTOP_AGENT_TOKEN
    && queryParams.get("desktop") === "1"
    && queryParams.get("token") !== DESKTOP_AGENT_TOKEN
  ) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  if (url === "/api/sync-summary" && method === "POST") {
    handleSyncSummary(req, res, {
      token: DESKTOP_AGENT_TOKEN,
      suppliedToken: queryParams.get("token"),
      profiles: readProfiles,
    });
    return;
  }

  if (url === "/api/run-state" && method === "GET") {
    if (!DESKTOP_AGENT_TOKEN || queryParams.get("token") !== DESKTOP_AGENT_TOKEN) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ running: isAgentRunActive() }));
    return;
  }

  if (url === "/api/prepare-restart" && method === "POST") {
    if (!DESKTOP_AGENT_TOKEN || queryParams.get("token") !== DESKTOP_AGENT_TOKEN) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    const lease = acquireRestartLease();
    if (!lease) {
      res.writeHead(409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ running: true }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(lease));
    return;
  }

  // ── WeChat Settings API ──
  if (url === "/api/wechat/status" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const creds = readWechatConfig();
    if (creds) {
      res.end(JSON.stringify({
        connected: true,
        botId: creds.botId ?? "微信助手",
        notifyTicketsMode: creds.notifyTicketsMode,
        hasLastPeer: Boolean(creds.lastPeer || creds.userId),
      }));
      return;
    }
    res.end(JSON.stringify({ connected: false }));
    return;
  }

  if (url === "/api/wechat/settings" && method === "PATCH") {
    if (!hasDesktopApiAccess(req, queryParams)) {
      sendTicketJson(res, 403, { ok: false, error: "需要桌面访问令牌" });
      return;
    }
    void readTicketJson(req).then((body) => {
      const parsed = z.object({
        notifyTicketsMode: z.enum(["wechat", "all", "off"]),
      }).strict().parse(body);
      const updated = updateWechatConfig({ notifyTicketsMode: parsed.notifyTicketsMode });
      if (!updated) return sendTicketJson(res, 404, { ok: false, error: "微信尚未连接" });
      return sendTicketJson(res, 200, { ok: true, notifyTicketsMode: updated.notifyTicketsMode });
    }).catch((error) => {
      sendTicketJson(res, error.statusCode || (error instanceof z.ZodError ? 400 : 500), {
        ok: false, error: String(error?.message || error),
      });
    });
    return;
  }

  if (url === "/api/wechat/login/start" && method === "POST") {
    (async () => {
      try {
        const qrResp = await requestWechat(FIXED_BASE_URL, null, "ilink/bot/get_bot_qrcode?bot_type=3", { local_token_list: [] });
        if (!qrResp.qrcode_img_content) {
          throw new Error("Tencent Gateway returned empty QR code payload");
        }
        const sessionKey = `s_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        activeWechatLogins.set(sessionKey, {
          qrcode: qrResp.qrcode,
          qrcodeUrl: qrResp.qrcode_img_content,
          startedAt: Date.now(),
          pollBaseUrl: FIXED_BASE_URL
        });
        
        const qrcodeSvgDataUrl = renderQrSvgDataUrl(qrResp.qrcode_img_content);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          sessionKey,
          qrcodeUrl: qrResp.qrcode_img_content,
          ...(qrcodeSvgDataUrl ? { qrcodeSvgDataUrl } : {}),
        }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    })();
    return;
  }

  if (url === "/api/wechat/login/poll" && method === "GET") {
    const sessionKey = queryParams.get("sessionKey");
    const verifyCode = queryParams.get("verifyCode") ?? "";
    const session = activeWechatLogins.get(sessionKey);
    
    if (!session) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid or expired login session" }));
      return;
    }

    (async () => {
      try {
        let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`;
        if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;

        const fetchUrl = `${session.pollBaseUrl}/${endpoint}`;
        const pollRes = await fetch(fetchUrl, {
          method: "GET",
          headers: { "iLink-App-Id": "bot", "iLink-App-ClientVersion": "132099" }
        });
        
        if (!pollRes.ok) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "wait" }));
          return;
        }

        const data = await pollRes.json();
        if (data.status === "scaned_but_redirect" && data.redirect_host) {
          session.pollBaseUrl = `https://${data.redirect_host}`;
        }

        if (data.status === "confirmed") {
          if (activeWechatLogins.get(sessionKey) !== session) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "expired" }));
            return;
          }
          const configData = {
            token: data.bot_token,
            savedAt: new Date().toISOString(),
            baseUrl: data.baseurl || session.pollBaseUrl,
            userId: data.ilink_user_id,
            botId: data.ilink_bot_id
          };
          if (typeof configData.token !== "string" || !configData.token) {
            throw new Error("Tencent Gateway returned empty bot credentials");
          }
          replaceJsonFile(WECHAT_SYNC_FILE, { get_updates_buf: "" });
          replaceJsonFile(WECHAT_CONFIG_FILE, configData, 2);
          wechatPeerContextTokens.clear();
          activeWechatLogins.delete(sessionKey);

          // Start WeChat Listener background loop automatically
          startWechatPolling(configData.baseUrl, configData.token);
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: data.status, botId: data.ilink_bot_id }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    })();
    return;
  }

  if (url === "/api/wechat/logout" && method === "POST") {
    if (DESKTOP_MODE) {
      // A logged-out state prevents reimporting credentials left by older versions.
      replaceJsonFile(WECHAT_CONFIG_FILE, null);
    } else if (existsSync(WECHAT_CONFIG_FILE)) {
      unlinkSync(WECHAT_CONFIG_FILE);
    }
    activeWechatLogins.clear();
    if (wechatPollingController) {
      wechatPollingController.abort();
      wechatPollingController = null;
    }
    for (const buf of wechatInboundBuffers.values()) clearTimeout(buf.timer);
    wechatInboundBuffers.clear();
    wechatPeerContextTokens.clear();
    if (existsSync(WECHAT_SYNC_FILE)) unlinkSync(WECHAT_SYNC_FILE);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── REST API: cron scheduler ──────────────────────────────
  if (url === "/api/cron/jobs" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(scheduler.listJobs()));
    return;
  }

  const enrichCronPayload = (payload) => {
    const out = { ...payload };
    const strategistCtx = sessions.peek(STRATEGIST_CONVERSATION_ID)?.activeForegroundDeliveryContext || null;
    const wechatConfig = readWechatConfig();
    if (!out.sourceChannel && strategistCtx?.sourceChannel) out.sourceChannel = strategistCtx.sourceChannel;
    if (!out.sourcePeer && strategistCtx?.sourcePeer) out.sourcePeer = strategistCtx.sourcePeer;
    if (!out.sourceChannel && Array.isArray(out.outputs) && out.outputs.includes("wechat")) {
      out.sourceChannel = "wechat";
    }
    if (out.sourceChannel === "wechat" && !out.sourcePeer && wechatConfig) {
      out.sourcePeer = wechatConfig.lastPeer || wechatConfig.userId || null;
    }
    if (!out.outputs || out.outputs.length === 0) {
      if (out.sourceChannel === "wechat") out.outputs = ["wechat", "chat_history"];
      else if (wechatConfig?.notifyTicketsMode === "all" && (wechatConfig.lastPeer || wechatConfig.userId)) {
        out.sourceChannel = "wechat";
        out.sourcePeer = wechatConfig.lastPeer || wechatConfig.userId;
        out.outputs = ["wechat", "chat_history"];
      } else {
        out.outputs = ["chat_history"];
      }
    }
    return out;
  };

  if (url === "/api/cron/jobs" && method === "POST") {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      try {
        const payload = enrichCronPayload(JSON.parse(body || "{}"));
        const job = scheduler.createJob(payload);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(job));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url === "/api/cron/jobs/once" && method === "POST") {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      try {
        const payload = enrichCronPayload(JSON.parse(body || "{}"));
        const job = scheduler.createOnceJob(payload);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(job));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  const cronJobRe = url.match(/^\/api\/cron\/jobs\/([^/]+)$/);
  if (cronJobRe) {
    const id = cronJobRe[1];
    if (method === "DELETE") {
      const ok = scheduler.deleteJob(id);
      res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok }));
      return;
    }
    if (method === "PATCH") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        try {
          const payload = JSON.parse(body || "{}");
          if (typeof payload.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
          const ok = scheduler.toggleJob(id, payload.enabled);
          res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (url === "/api/orchestrator" || url.startsWith("/api/orchestrator/")) {
    if (!hasDesktopApiAccess(req, queryParams)) {
      sendTicketJson(res, 403, { ok: false, error: "需要桌面访问令牌" });
      return;
    }
    void handleTicketHttp(req, res, url, method, queryParams).catch(error => {
      sendTicketJson(res, error.statusCode || (error instanceof z.ZodError ? 400 : 500), {
        ok: false, error: String(error?.message || error),
      });
    });
    return;
  }

  // ── REST API: history ─────────────────────────────────────
  if (url === "/api/history" && method === "GET") {
    const authorized = hasDesktopApiAccess(req, queryParams);
    const history = readHistory().filter(item => (
      !item.id.startsWith("wrk_") || ticketStore.findByWorkerConversationId(item.id)
    ) && (authorized || (item.id !== STRATEGIST_CONVERSATION_ID && !item.id.startsWith("wrk_"))));
    /* 列表只返回摘要，不带消息内容，避免传输几MB JSON。
       model/effort/profileId 是这条对话上次用的那套选择：前端的 localStorage
       只存最近 60 条、且换台机器或清一次缓存就没了，而历史能存很久——从历史
       里翻出一条旧对话时，还原模型只能靠这里这份。 */
    const summaries = history.map(({ id, title, date, sessionId, sessionProvider, model, effort, codexSpeed, profileId, role, ticketId, messages }) => ({
      id, title, date, sessionId: sessionId ?? null, sessionProvider: sessionProvider ?? null,
      model: model ?? null, effort: effort ?? null, profileId: profileId ?? null,
      ...(codexSpeed ? { codexSpeed } : {}),
      ...(role ? { role } : {}),
      ...(ticketId ? { ticketId } : {}),
      messageCount: messages ? messages.length : 0,
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(summaries));
    return;
  }

  /* Antigravity 能选哪些模型、每个认哪些档位。前端拿它填模型菜单和档位选择器，
     所以这两处不再需要各自写死一张表——模型升级由 `agy models` 自己带过来。
       models  菜单要显示的（每个系列只留最新的一个）
       efforts 全目录，含已经从菜单上撤下来但还能跑的旧版本；档位选择器和
               「这个模型属于哪个账号」的反推都要认它们
       live    false = 还在用 provider 里那张兜底表，一次都没查成功过
       stale   true = 这份已经过期（通常是刚才那次查询失败了），前端要过一会儿再问
     ?wait=1 会等这一次刷新查完（有超时上限）。界面首开时用它，别拿兜底表把
     菜单定死；之后按 TTL 在后台刷，接口本身不等。 */
  if (url === "/api/agy/models" && method === "GET") {
    // url 已经把 query 剥掉了，参数得从 req.url 上取
    const wait = new URL(req.url ?? "/", "http://localhost").searchParams.get("wait") === "1";
    const refresh = refreshAgyModelCatalog();
    const respond = () => {
      const efforts = {};
      for (const entry of agyProvider.getCatalog()) efforts[entry.model] = entry.efforts;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        live: agyProvider.hasLiveCatalog(),
        stale: !agyProvider.hasLiveCatalog() || Date.now() - _agyModelsFetchedAt >= AGY_MODELS_TTL_MS,
        models: agyProvider.menuModels(),
        efforts,
      }));
    };
    if (wait) refresh.then(respond, respond); else respond();
    return;
  }

  /* ChatGPT 会员能选哪些模型。前端拿它填模型菜单，所以那边不再写死一张表——
     模型升级由 Codex CLI 自己的 models_cache.json 带过来。
       models  菜单要显示的（按 OpenAI 的 priority 取前几个，弃用的不算）
       all     全目录，含内部模型和已下线的旧版本：还选着旧模型的对话要认得出
               它属于这个账号，不然反推会把它算到别家头上
       live    false = 还在用 provider 里那张兜底表，缓存文件一次都没读到过
     读的是本地文件（毫秒级），不像 agy 那条要起进程，所以没有 ?wait 这一说。 */
  if (url === "/api/codex/models" && method === "GET") {
    refreshCodexModelCatalog();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      live: codexProvider.hasLiveCatalog(),
      models: codexProvider.menuModels(),
      all: codexProvider.knownModels(),
    }));
    return;
  }

  if (url === "/api/auth-profile" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(toPublicProfiles()));
    return;
  }

  if (url === "/api/providers" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ providers: listDispatchProviders() }));
    return;
  }

  // ── Claude subscription auth status ──────────────────────────
  // Run `claude auth status` — the only reliable way to check login state,
  // since credentials may be stored in the system keychain rather than a file.
  // 顶层的 authenticated / detail 仍是主号的（老前端只认这两个）；accounts 按账号 id 列出
  // 每个 Claude 会员账号各自的登录状态，额外账号带着自己的 CLAUDE_CONFIG_DIR 去问。
  if (url === "/api/health/claude-auth" && method === "GET") {
    const claudeProfiles = readProfiles().profiles.filter(p => p.provider === "claude");
    Promise.all(claudeProfiles.map(async profile => [profile.id, await queryClaudeAuthStatus(profile)]))
      .then((entries) => {
        const accounts = Object.fromEntries(entries.map(([id, status]) => [id, {
          authenticated: status.authenticated,
          email: status.email,
          subscriptionType: status.subscriptionType,
        }]));
        const primary = entries.find(([id]) => id === PRIMARY_CLAUDE_PROFILE_ID)?.[1];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          authenticated: primary?.authenticated === true,
          detail: primary?.detail ?? {},
          accounts,
        }));
      })
      .catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      });
    return;
  }

  // 给某个 Claude 会员账号登录：开一个终端窗口跑官方的 claude auth login。
  // 登录本身在浏览器和那个窗口里完成，这里不等结果；前端轮询上面的状态接口看登没登上。
  if (url === "/api/claude-accounts/login" && method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch { }
      const profile = readProfiles().profiles.find(p => p.id === String(payload.profileId ?? ""));
      if (!profile || profile.provider !== "claude") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "不是 Claude 会员账号" }));
        return;
      }
      const dir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
      // 先把共用的目录链好再让 CLI 起来，否则它会在新目录里自己建一份
      if (dir) prepareClaudeAccountDir(dir);
      const claudeBin = findClaudeBinary();
      const loginEnv = claudeBin ? withPrependedPath(process.env, dirname(claudeBin)) : process.env;
      const result = launchClaudeLogin({ dir, email: payload.email, env: loginEnv, spawnImpl: spawn });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    });
    return;
  }

  if (url === "/api/health/codex-auth" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ authenticated: isCodexAuthAvailable(), binary: Boolean(findCodexBinary()) }));
    return;
  }

  // ChatGPT（Codex）会员软件内登录：优先复用本地 ~/.codex/auth.json；
  // 未登录时静默调用随包内置的 codex.exe login 唤起浏览器完成 OAuth（支持 device 模式兜底）。
  if (url === "/api/codex/login" && method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      (async () => {
        let payload = {};
        try { payload = JSON.parse(body || "{}"); } catch { }
        if (isCodexAuthAvailable() && payload.force !== true) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, alreadyAuthenticated: true, reused: true, launched: false }));
          return;
        }
        const found = findCodexBinary();
        const mode = payload.mode === "device" ? "device" : "browser";
        const result = await startCodexLogin({
          bin: found?.bin ?? null,
          pathDirs: found?.pathDirs ?? [],
          mode,
          env: process.env,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: Boolean(result.launched || result.alreadyDone), ...result }));
      })().catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      });
    });
    return;
  }

  if (url === "/api/health/agy-auth" && method === "GET") {
    const binary = findAgyBinary();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      authenticated: isAgyAuthAvailable(),
      installed: Boolean(binary),
      binary,
      installUrl: AGY_INSTALL_URL,
    }));
    return;
  }

  // Gemini（Antigravity / agy）会员登录：已登录直接复用；已装未登拉起 agy 认证；未装返回官方安装地址。
  if (url === "/api/agy/login" && method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch { }
      if (isAgyAuthAvailable() && payload.force !== true) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, alreadyAuthenticated: true, reused: true, launched: false }));
        return;
      }
      const result = launchAgyLogin({ bin: findAgyBinary(), env: process.env, spawnImpl: spawn });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    });
    return;
  }

  if (url === "/api/local-image" && method === "GET") {
    void serveLocalImage(req, res, queryParams.get("path"));
    return;
  }

  // AI 回复里提到的本地文件路径会被 marked 渲染成 <a>，但那从来不是能在
  // webview 里跳转的 URL——前端拦下点击后转发到这里，用系统默认程序打开，
  // 跟双击文件一个效果。
  if (url === "/api/open-file" && method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
      const raw = String(payload.path || "").trim().replace(/^["'](.+)["']$/, "$1");
      // file:// URI 在 Windows 上是 file:///D:/foo，去掉协议头后会多带一个
      // 前导斜杠（/D:/foo），得单独摘掉；posix 下 file:///Users/x 去掉协议头
      // 正好就是 /Users/x，不用再处理。
      let cleaned = raw.replace(/^file:\/\//i, "");
      if (/^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
      try { cleaned = decodeURIComponent(cleaned); } catch { /* 不是合法的 % 编码就原样用 */ }
      const target = cleaned ? (isAbsolute(cleaned) ? resolve(cleaned) : resolve(DEFAULT_CWD, cleaned)) : "";
      if (!target || !existsSync(target)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "文件不存在，可能已经被移动或删除" }));
        return;
      }
      const opener = process.platform === "win32" ? "explorer.exe"
        : process.platform === "darwin" ? "open"
        : "xdg-open";
      try {
        // 不加 detached——实测过 Windows 上 detached:true 会额外带出一个
        // conhost 窗口一闪；explorer.exe 本来就是转发给已经在跑的 shell 就退出，
        // 不需要靠 detached 活过父进程。
        const child = spawn(opener, [target], { windowsHide: true, stdio: "ignore" });
        // explorer.exe 打开文件这个用法在 Windows 上无条件返回 1，不代表失败，
        // 所以这里只接住 error 事件防止把进程带崩，不拿退出码判断成败。
        child.on("error", () => { });
        child.unref();
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `打开失败：${String(err?.message || err)}` }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url === "/api/usage-limits" && method === "GET") {
    (async () => {
      // claude 仍是主号那份；额外的 Claude 会员账号各查各的，放在 claudeAccounts 里按 id 取
      // 已隐藏的会员账号跳过轮询，避免对停用/被封账号反复查询报错
      const allProfiles = readProfiles().profiles;
      const primaryClaude = allProfiles.find(p => p.id === PRIMARY_CLAUDE_PROFILE_ID);
      const codexProfile = allProfiles.find(p => p.provider === "codex");
      const agyProfile = allProfiles.find(p => p.provider === "antigravity");
      const extraClaudeProfiles = allProfiles.filter(p => isExtraClaudeAccount(p) && !p.hidden);
      const agyUnavailable = agyProfile?.hidden
        ? { provider: "antigravity", status: "hidden", authenticated: null, available: false }
        : isAgyAuthAvailable()
          ? null
          : { provider: "antigravity", status: "unauthenticated", authenticated: false, available: false };
      // Gemini 和其他会员同时开始查，响应只读取 Gemini 当时的缓存。
      if (!agyUnavailable) refreshAntigravityUsageLimits();
      const [claude, codex, ...extraClaude] = await Promise.all([
        primaryClaude?.hidden
          ? Promise.resolve({ provider: "claude", status: "hidden" })
          : getClaudeSubscriptionLimits(),
        codexProfile?.hidden
          ? Promise.resolve({ provider: "codex", status: "hidden" })
          : queryCodexSubscriptionLimits(),
        ...extraClaudeProfiles.map(profile => getClaudeSubscriptionLimits(profile)),
      ]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        providers: {
          claude,
          claudeAccounts: Object.fromEntries(extraClaudeProfiles.map((profile, i) => [profile.id, extraClaude[i]])),
          codex,
          antigravity: agyUnavailable ?? _agyUsageCache
            ?? { provider: "antigravity", status: "loading", authenticated: null, available: false },
        },
      }));
    })().catch((err) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    });
    return;
  }

  if (url === "/api/auth-profile/test" && method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      (async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const current = readProfiles();
          const existing = payload.profileId
            ? current.profiles.find(p => p.id === String(payload.profileId))
            : null;
          const provider = String(payload.provider || existing?.provider || "anthropic").trim().toLowerCase();
          const apiKey = String(payload.apiKey || existing?.apiKey || "").trim();
          const rawBase = String(payload.baseUrl || existing?.baseUrl || "").trim();
          const model = String(payload.model || existing?.sonnetModel || existing?.opusModel || "").trim();

          if (!apiKey) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "请先填写 API 密钥" }));
            return;
          }
          const defaultBase = provider === "anthropic" ? "https://api.anthropic.com" : "";
          const base = (rawBase || defaultBase).replace(/\/+$/, "");
          if (!base) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "请填写 Base URL" }));
            return;
          }
          const endpoint = base.endsWith("/v1/messages")
            ? base
            : base.endsWith("/v1")
              ? `${base}/messages`
              : `${base}/v1/messages`;
          const headers = {
            "Content-Type": "application/json",
            "anthropic-version": "2023-06-01",
            ...(provider === "anthropic"
              ? { "x-api-key": apiKey }
              : { Authorization: `Bearer ${apiKey}`, "x-api-key": apiKey }),
          };
          const probeModel = model || (provider === "anthropic" ? "claude-haiku-4-5-20251001" : "deepseek-chat");
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 12_000);
          const startedAt = Date.now();
          let probeRes;
          try {
            probeRes = await fetchMaybeViaProxy(endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify({
                model: probeModel,
                max_tokens: 1,
                messages: [{ role: "user", content: "ping" }],
              }),
              signal: ac.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          const latencyMs = Date.now() - startedAt;
          if (probeRes.ok) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, latencyMs, model: probeModel }));
            return;
          }
          const text = await probeRes.text().catch(() => "");
          let errMsg = `HTTP ${probeRes.status}`;
          try {
            const j = JSON.parse(text);
            const m = j?.error?.message || j?.message;
            if (m) errMsg = `${probeRes.status} · ${String(m).slice(0, 140)}`;
          } catch {
            if (text.trim()) errMsg = `${probeRes.status} · ${text.trim().slice(0, 120)}`;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, status: probeRes.status, latencyMs, error: errMsg }));
        } catch (err) {
          const msg = err?.name === "AbortError" ? "连接超时（12秒），请检查网络或代理设置" : String(err?.message || err);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: msg }));
        }
      })();
    });
    return;
  }

  if (url === "/api/auth-profile" && method === "PUT") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        const current = readProfiles();
        let next;
        let addedProfileId = null;

        if (payload.action === "activate") {
          // 切换当前账号（若此前被隐藏则顺带恢复可见）
          const id = String(payload.profileId ?? "");
          if (!current.profiles.some(p => p.id === id)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "账号不存在" }));
            return;
          }
          const profiles = current.profiles.map(p => {
            if (p.id !== id || !p.hidden) return p;
            const { hidden: _hidden, ...visible } = p;
            return visible;
          });
          next = { ...current, profiles, activeProfileId: id };

        } else if (payload.action === "set-hidden") {
          const id = String(payload.profileId ?? "");
          const hidden = payload.hidden === true;
          const target = current.profiles.find(p => p.id === id);
          if (!target) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "账号不存在" }));
            return;
          }
          if (hidden && current.profiles.filter(p => p.id !== id && !p.hidden).length === 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "至少保留一个可见账号" }));
            return;
          }
          const profiles = current.profiles.map(p => {
            if (p.id !== id) return p;
            if (hidden) return { ...p, hidden: true };
            const { hidden: _hidden, ...visible } = p;
            return visible;
          });
          const activeProfileId = hidden && current.activeProfileId === id
            ? pickFallbackActiveProfileId(profiles)
            : current.activeProfileId;
          next = { profiles, activeProfileId };

        } else if (payload.action === "add") {
          // 新增账号
          const profile = normalizeProfile(payload.profile ?? {});
          // id 决定额外 Claude 账号的配置目录，撞上已有的就等于两个账号共用一份登录
          if (current.profiles.some(p => p.id === profile.id)) profile.id = genProfileId();
          if (!isSubscriptionProvider(profile.provider) && !profile.apiKey) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "API Key 不能为空" }));
            return;
          }
          if (!profile.baseUrl && profile.provider !== "anthropic" && !isSubscriptionProvider(profile.provider)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Base URL 不能为空" }));
            return;
          }
          if (profile.provider === "claude") {
            // 刚加的 Claude 会员账号还没登录，切过去下一条消息就会报错；登上之后用户自己点它
            if (profile.name === "claude") {
              const count = current.profiles.filter(p => p.provider === "claude").length;
              profile.name = `Claude 会员 ${count + 1}`;
            }
            const dir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
            if (dir) prepareClaudeAccountDir(dir);
            next = { ...current, profiles: [...current.profiles, profile] };
          } else {
            next = { ...current, profiles: [...current.profiles, profile], activeProfileId: profile.id };
          }
          addedProfileId = profile.id;

        } else if (payload.action === "update") {
          // 编辑已有账号
          const id = String(payload.profile?.id ?? "");
          const target = current.profiles.find(p => p.id === id);
          if (!target) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "账号不存在" }));
            return;
          }
          const updated = normalizeProfile({ ...target, ...payload.profile, id: target.id, provider: target.provider });
          if (!isSubscriptionProvider(updated.provider) && !updated.apiKey) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "API Key 不能为空" }));
            return;
          }
          if (!updated.baseUrl && updated.provider !== "anthropic" && !isSubscriptionProvider(updated.provider)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Base URL 不能为空" }));
            return;
          }
          next = { ...current, profiles: current.profiles.map(p => p.id === id ? updated : p) };

        } else if (payload.action === "delete") {
          // 删除账号（不能删 Claude 主号 / 不能删到空；额外加的 Claude 会员账号可以删）
          const id = String(payload.profileId ?? "");
          const target = current.profiles.find(p => p.id === id);
          if (!target || (target.provider === "claude" && !isExtraClaudeAccount(target))) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "该账号不能删除" }));
            return;
          }
          const profiles = current.profiles.filter(p => p.id !== id);
          if (!profiles.some(p => !p.hidden)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "至少保留一个可用账号" }));
            return;
          }
          const activeProfileId = current.activeProfileId === id
            ? pickFallbackActiveProfileId(profiles)
            : current.activeProfileId;
          next = { profiles, activeProfileId };

        } else {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown action" }));
          return;
        }

        const changed = JSON.stringify(current) !== JSON.stringify(next);
        // 凭据或端点变了的账号，它在所有对话里的派发会话都要作废——否则别的
        // 对话会拿着旧 session id 去 resume，而用的是新 key / 新 baseUrl
        const authFingerprint = (p) => JSON.stringify([
          p?.apiKey ?? "", p?.baseUrl ?? "", p?.provider ?? "",
          p?.opusModel ?? "", p?.sonnetModel ?? "", p?.haikuModel ?? "",
        ]);
        const beforeById = new Map((current.profiles || []).map(p => [p.id, authFingerprint(p)]));
        for (const p of next.profiles || []) {
          const before = beforeById.get(p.id);
          // 新增的账号没有旧会话，不用管；只处理「存在过且指纹变了」的
          if (before !== undefined && before !== authFingerprint(p)) {
            forgetDispatchSessionsForProfile(p.id);
          }
        }
        // 账号被删掉或隐藏时同样作废派发会话，免得继续往停用账号派单
        for (const id of beforeById.keys()) {
          const nextProfile = (next.profiles || []).find(p => p.id === id);
          if (!nextProfile || nextProfile.hidden) forgetDispatchSessionsForProfile(id);
        }
        writeProfiles(next);
        // 加了个不切过去的账号，或隐藏/恢复非当前账号时，当前对话的会话不受影响，别清
        const resetSession = changed && !(
          (payload.action === "add" || payload.action === "set-hidden")
          && next.activeProfileId === current.activeProfileId
        );
        if (resetSession) clearSession();
        for (const removed of current.profiles) {
          if (isExtraClaudeAccount(removed) && !next.profiles.some(p => p.id === removed.id)) {
            forgetRemovedClaudeAccount(removed);
          }
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          resetSession,
          ...(addedProfileId ? { addedProfileId } : {}),
          data: toPublicProfiles(next),
        }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad request" }));
      }
    });
    return;
  }

  const historyItemRe = url.match(/^\/api\/history\/([^/]+)$/);
  if (historyItemRe) {
    const id = historyItemRe[1];
    const workerId = id.startsWith("wrk_");
    const managedRole = workerId || id === STRATEGIST_CONVERSATION_ID;
    if (managedRole && !hasDesktopApiAccess(req, queryParams)) {
      return sendTicketJson(res, 403, { ok: false, error: "需要桌面访问令牌" });
    }
    if (workerId && !ticketStore.findByWorkerConversationId(id)) {
      return sendTicketJson(res, 404, { ok: false, error: "工单不在当前 Vault" });
    }
    if (method === "PATCH") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const reply = (status, data) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };
        try {
          if (deletedHistoryConversationIds.has(id)) return reply(410, { error: "conversation deleted" });
          const current = readHistory().find(h => h.id === id);
          if (!current) return reply(404, { error: "not found" });
          const payload = JSON.parse(body || "{}");
          const title = typeof payload.title === "string" ? payload.title.trim() : "";
          if (!title || title.length > 120 || /[\r\n]/.test(title)) {
            return reply(400, { error: "invalid title" });
          }
          // Save only this conversation and publish the title after the write succeeds.
          shardStore.save({ ...current, title });
          current.title = title;
          dirtyConversationIds.delete(id);
          reply(200, { ok: true, title });
        } catch {
          reply(400, { error: "could not save title" });
        }
      });
      return;
    }
    if (method === "GET") {
      const conv = readHistory().find(h => h.id === id);
      if (conv) {
        res.writeHead(200, { "Content-Type": "application/json" });
        const { subtaskSessions, ...publicConversation } = conv;
        res.end(JSON.stringify({ ...publicConversation, subtaskServerBootId: SUBTASK_SERVER_BOOT_ID }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
      return;
    }
    if (method === "PUT") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        try {
          if (deletedHistoryConversationIds.has(id)) {
            res.writeHead(410, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "conversation deleted" }));
            return;
          }
          const payload = JSON.parse(body || "{}");
          // 这些字段只由服务端维护，旧页面的延迟保存不能覆盖较新的子任务记录、会话或军师/工单角色。
          const { subtaskSessions, subtaskSnapshots, subtaskServerBootId, role, ticketId, contextResetIndex, ...safePayload } = payload;
          if (workerId) {
            for (const key of ["profileId", "model", "effort", "codexSpeed", "sessionId", "sessionProvider"]) delete safePayload[key];
          }
          const saved = upsertHistoryConversation({ ...safePayload, id });
          if (!saved) throw new Error("invalid conversation");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, title: saved.title }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "bad request" }));
        }
      });
      return;
    }
    if (method === "DELETE") {
      if (workerId) {
        const ticket = ticketStore.findByWorkerConversationId(id);
        void orchestrator.resetTicket(ticket.id, () => {
          shardStore.remove(id);
          writeHistory(readHistory().filter(item => item.id !== id));
          disposeConversationState(id);
        }).then(result => sendTicketJson(res, result.ok ? 200 : 409, result))
          .catch(error => sendTicketJson(res, 500, { ok: false, error: error.message }));
        return;
      }
      if (managedRole) return sendTicketJson(res, 409, { ok: false, error: "Fellow 主对话可通过「整理记忆」开启干净上下文。" });
      deletedHistoryConversationIds.add(id);
      const history = readHistory().filter(h => h.id !== id);
      // 磁盘上的删除只从这里发生——flush 不再按内存全集去删
      shardStore.remove(id);
      writeHistory(history);
      // 内存里那份也得跟着走，不然子进程会活得比对话久
      disposeConversationState(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
  }

  // ── Static assets ─────────────────────────────────────────
  if (url !== "/" && url !== "/index.html") {
    const filePath = resolvePublicFile(url);
    if (filePath && existsSync(filePath)) {
      const mime = MIME[extname(filePath)] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
      res.end(readFileSync(filePath));
      return;
    }
  }
  // index.html 里内联了全部前端逻辑，没有 Cache-Control 时 WebView2 会把它当可缓存
  // 资源留在磁盘缓存里——桌面端重启进程不会清这个缓存，改完代码重启 app 还在跑旧版本，
  // 排查起来极容易误判成别的 bug。强制 no-store，保证每次加载都从 server 现读现给。
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": CHAT_PAGE_CSP,
  });
  res.end(readFileSync(htmlPath, "utf8"));
});


// ── WebSocket ─────────────────────────────────────────────

const wss = new WebSocketServer({ noServer: true });

http.on("upgrade", (req, socket, head) => {
  const params = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`).searchParams;
  if (DESKTOP_AGENT_TOKEN && params.get("token") !== DESKTOP_AGENT_TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

function normalizeAskUserQuestions(input) {
  const rawQuestions = Array.isArray(input?.questions) ? input.questions : [];
  return rawQuestions.slice(0, 4).map((raw, index) => {
    const question = typeof raw?.question === "string" && raw.question.trim()
      ? raw.question.trim()
      : `Question ${index + 1}`;
    const header = typeof raw?.header === "string" && raw.header.trim()
      ? raw.header.trim().slice(0, 24)
      : `Q${index + 1}`;
    const options = Array.isArray(raw?.options) ? raw.options.slice(0, 4).map((opt, optIndex) => ({
      label: typeof opt?.label === "string" && opt.label.trim() ? opt.label.trim() : `Option ${optIndex + 1}`,
      description: typeof opt?.description === "string" ? opt.description.trim() : "",
      ...(typeof opt?.preview === "string" ? { preview: opt.preview } : {}),
    })).filter(opt => opt.label) : [];
    return {
      question,
      header,
      options,
      multiSelect: raw?.multiSelect === true,
    };
  }).filter(q => q.question && q.options.length >= 2);
}

function makeAbortError(message) {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

// ── Background-run state ─────────────────────────────────
// Runs must survive WebSocket drops (sleep/wake, webview reloads, proxy switches),
// so run state never lives on the connection: a dropped socket detaches the client
// but leaves the run alive; events are buffered and flushed when it reconnects.
// The per-conversation half of that state (abort controller, pending clarification
// question, turn bookkeeping) now sits on `session`; what stays here is what belongs
// to the connection or the process, not to any one conversation.
let activeWs = null;
let activeQueuedPromptDrainer = null;
const DETACHED_BUFFER_MAX = 2000;
let detachedBuffer = [];
const RESTART_LEASE_MS = 15_000;
let restartLease = null;

const taskEventOwners = new Map();
const taskEventOwnerTimers = new Map();
const TASK_EVENT_OWNER_TTL_MS = 5 * 60_000;

/* runtime 没了，挂在它身上的记录就都不作数了：signature 是它按哪套参数起的，
   conversationId 是它属于哪个对话，applied* 是它当前的 permissionMode / model。
   分散着一处处置空，漏掉一个就会拿旧记录去判断新进程——applied* 尤其危险，
   它一旦漏清，下一轮会以为「值没变」而跳过 setModel，新进程就跑在错的模型上。 */
function forgetClaudeRuntimeBinding() {
  session.claudeRuntimeSignature = null;
  session.claudeRuntimeConversationId = null;
  session.claudeRuntimeAppliedPermissionMode = null;
  session.claudeRuntimeAppliedModel = null;
  session.claudeRuntimeRoute = null;
}

/* runtime 刚按 options 起来：记下它此刻在跑的 permissionMode / model，
   下一轮拿来比对。model 在 options 里可能是 undefined（第三方 provider 走
   env 的 ANTHROPIC_MODEL，不设 options.model），undefined 本身就是有效记录。 */
function noteClaudeRuntimeStarted(signature, conversationId, options, route = null) {
  session.claudeRuntimeSignature = signature;
  session.claudeRuntimeConversationId = conversationId;
  session.claudeRuntimeAppliedPermissionMode = options.permissionMode;
  session.claudeRuntimeAppliedModel = options.model;
  session.claudeRuntimeRoute = route;
}

/**
 * 进程重启后，槽位由前端 setSession 按对话记录恢复，内存里没有归属。最后一条经由
 * 这家原生会话的消息是哪个账号发的，那条会话就是谁的。没有带标记的消息（老对话）
 * 返回 undefined——不知道就是不知道，别猜。
 */
function nativeSessionOwnerFromHistory(conversationId, family) {
  const messages = conversationId ? readHistory().find(conv => conv.id === conversationId)?.messages || [] : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const via = messages[i]?.via;
    if (via && !via.dispatch && nativeSessionFamily(via.provider) === family) return via.profileId ?? null;
  }
  return undefined;
}

/**
 * 槽位里那条原生会话要不是这个账号建的，就别拿去续接。
 *
 * 同属 Claude SDK 的几个账号（会员、DeepSeek、OpenRouter……）共用 sessionId 这一个槽。
 * 拿 Claude 会员的会话去接 DeepSeek，对方要么认不出别家的思考签名直接报错，要么静默
 * 地在别人的记录上往下写。前端换账号时通常会先发 reset 把槽清掉，但那要看服务端记着
 * 的全局账号变没变——多开几个对话交叉切账号时它不一定变，这里兜底。
 * 放手之后这一轮就是「没有原生会话」，会按对话历史整段补上下文。归属不明（没有标记的
 * 老对话）时不动，维持原来的行为。
 */
function releaseForeignNativeSession(route) {
  if (!route || route.dispatch) return;
  const family = nativeSessionFamily(route.provider);
  if (family === "codex") {
    if (session.codexThreadId && session.codexThreadProfileId && session.codexThreadProfileId !== route.profileId) {
      clearCodexThread();
    }
    return;
  }
  if (family === "antigravity") {
    // 常驻进程绑着旧会话，下一轮的复用检查对不上会自己换进程
    if (session.agyConversationId && session.agyConversationProfileId && session.agyConversationProfileId !== route.profileId) {
      clearAgyConversation();
    }
    return;
  }
  const runtimeRoute = session.hasClaudeRuntime && session.claudeRuntime.started ? session.claudeRuntimeRoute : null;
  const runtimeForeign = Boolean(runtimeRoute && runtimeRoute.profileId !== route.profileId);
  const slotForeign = Boolean(session.sessionId && session.sessionProfileId && session.sessionProfileId !== route.profileId);
  if (!runtimeForeign && !slotForeign) return;
  // 后台任务还挂在旧 runtime 上：Claude 那条路会拦下这一轮并说明原因，这里不抢着关
  if (runtimeForeign && session.claudeRuntime.taskIds.size > 0) return;
  if (runtimeForeign) {
    session.claudeRuntime.close();
    forgetClaudeRuntimeBinding();
  }
  if (session.sessionId) clearSession();
}

/**
 * 删掉的额外 Claude 账号：先停掉跑在它身上的常驻进程（进程开着，目录里的文件删不掉，
 * 它也会接着用那份登录），再清它的配置目录。目录删不干净只记日志——凭证在第一步
 * 就删了，剩下的是些缓存，不值得让删除账号这件事失败。
 */
function forgetRemovedClaudeAccount(profile) {
  if (session.claudeRuntime.started && session.claudeRuntimeRoute?.profileId === profile.id) {
    session.claudeRuntime.close();
    forgetClaudeRuntimeBinding();
  }
  if (session.sessionProfileId === profile.id) clearSession();
  const dir = claudeAccountConfigDir(profile, CLAUDE_ACCOUNTS_DIR);
  if (!dir) return;
  try {
    removeClaudeAccountDir(dir, CLAUDE_ACCOUNTS_DIR);
  } catch (error) {
    console.warn(`[claude-account] 账号 ${profile.id} 的配置目录没删干净：${error.message}`);
  }
}

function getActiveRestartLease() {
  if (restartLease && restartLease.expiresAt > Date.now()) return restartLease;
  restartLease = null;
  return null;
}

function acquireRestartLease() {
  const existing = getActiveRestartLease();
  if (existing) return existing;
  if (isAgentWorkActive()) return null;
  restartLease = {
    lease: crypto.randomUUID(),
    expiresAt: Date.now() + RESTART_LEASE_MS,
  };
  // The process is about to restart, so close an otherwise-idle persistent
  // Query under the same atomic lease. This prevents a late autonomous SDK
  // continuation from starting between the lease grant and process restart.
  if (session.claudeRuntime.started) {
    session.claudeRuntime.close();
    forgetClaudeRuntimeBinding();
  }
  return restartLease;
}

function currentAgentEventOwner() {
  // 会话归属优先信事件泵绑定的 context：它跟着这条事件流走，异步子任务隔多久
  // 回来都不会认错人。requestId 仍取当下的前台请求——一轮里 steering 会换
  // requestId，「正在响应哪条用户消息」本来就该是此刻的值；但只有在前台请求
  // 确实属于同一个会话时才认，否则宁可留空，也不能把别的会话的 id 贴上来。
  const bound = agentContext.getStore();
  if (bound?.conversationId) {
    if (session.activeForegroundRequestId && session.activeForegroundConversationId === bound.conversationId) {
      return { requestId: session.activeForegroundRequestId, conversationId: bound.conversationId };
    }
    if (session.claudeAutoWakeOwner?.conversationId === bound.conversationId) return session.claudeAutoWakeOwner;
    return { requestId: null, conversationId: bound.conversationId };
  }

  // 没有绑定 context 的路径（微信通道、一次性 dispatch 等）维持原来的判断
  if (session.activeForegroundRequestId || session.activeForegroundConversationId) {
    return {
      requestId: session.activeForegroundRequestId,
      conversationId: session.activeForegroundConversationId,
    };
  }
  if (session.claudeAutoWakeOwner) return session.claudeAutoWakeOwner;
  return {
    requestId: null,
    conversationId: session.claudeRuntimeConversationId,
  };
}

function scheduleTaskEventOwnerCleanup(taskId) {
  clearTimeout(taskEventOwnerTimers.get(taskId));
  const timer = setTimeout(() => {
    taskEventOwnerTimers.delete(taskId);
    taskEventOwners.delete(taskId);
  }, TASK_EVENT_OWNER_TTL_MS);
  timer.unref?.();
  taskEventOwnerTimers.set(taskId, timer);
}

function ensureTaskEventOwner(event) {
  if (!isTaskLifecycleEvent(event) || !event.task_id) return null;
  let owner = taskEventOwners.get(event.task_id);
  if (!owner) {
    owner = currentAgentEventOwner();
    taskEventOwners.set(event.task_id, owner);
  }
  const terminalUpdate = event.subtype === "task_updated"
    && ["completed", "failed", "killed"].includes(event.patch?.status);
  if (event.subtype === "task_notification" || terminalUpdate) {
    scheduleTaskEventOwnerCleanup(event.task_id);
  }
  return owner;
}

function setClaudeAutoWakeOwner(owner) {
  if (!owner) return;
  session.claudeAutoWakeOwner = owner;
  clearTimeout(session.claudeAutoWakeOwnerTimer);
  session.claudeAutoWakeOwnerTimer = setTimeout(() => {
    session.claudeAutoWakeOwner = null;
    session.claudeAutoWakeOwnerTimer = null;
  }, 30_000);
  session.claudeAutoWakeOwnerTimer.unref?.();
}

function tagAgentEvent(obj) {
  if (!obj || (obj.type === "system" && obj.subtype === "init")) return obj;
  const owner = isTaskLifecycleEvent(obj)
    ? (ensureTaskEventOwner(obj) ?? currentAgentEventOwner())
    : currentAgentEventOwner();
  const tagged = { ...obj };
  if (!("userMessageId" in tagged) && owner?.requestId) tagged.userMessageId = owner.requestId;
  if (!("conversationId" in tagged) && owner?.conversationId) tagged.conversationId = owner.conversationId;
  return tagged;
}

/* 这几个是连接级的，不属于任何一个对话：前端在路由判断之前就处理它们，
   给它们贴上归属反而会被当成「别人的事件」拦掉。其余一律要带归属。 */
const CONNECTION_LEVEL_EVENTS = new Set([
  "ping",
  "sessions_snapshot",
  "steering_snapshot",
  "reset_complete",
  "tickets_snapshot",
  "ticket_updated",
  "ticket_action_error",
  "strategist_context",
  "strategist_compacted",
]);

const deliver = (obj) => {
  /* 会话相关的事件必须带上它属于哪个对话，否则前端没法路由——多开时
     别的对话的 request_ack 会被当成当前对话的，界面上就凭空多出一个
     「正在生成」的三个点，而那一轮其实早结束了。
     在出口统一补，比在几十个 deliver 调用点逐个记得加要可靠。 */
  if (
    obj && typeof obj === "object" && typeof obj.type === "string"
    && !("conversationId" in obj) && !CONNECTION_LEVEL_EVENTS.has(obj.type)
  ) {
    const boundId = agentContext.getStore()?.conversationId ?? null;
    if (boundId) obj = { ...obj, conversationId: boundId };
  }

  if (activeWs && activeWs.readyState === activeWs.OPEN) {
    try {
      activeWs.send(JSON.stringify(obj));
      return;
    } catch (error) {
      console.warn("[Web Agent] WebSocket delivery failed; buffering until reconnect:", String(error));
      activeWs = null;
    }
  }
  // No client attached: buffer so the UI can catch up after reconnect, but only
  // while something is actually in flight (run or unanswered question).
  if (isAgentRunActive()) {
    detachedBuffer.push(obj);
    if (detachedBuffer.length > DETACHED_BUFFER_MAX) {
      detachedBuffer.splice(0, detachedBuffer.length - DETACHED_BUFFER_MAX);
    }
  }
};

function observeOrchestratorEvent(tagged, context) {
  if (!context?.workerAttempt || tagged.userMessageId !== context.requestId) return;
  const convId = context.conversationId;
  const attempt = context.workerAttempt;
  if (tagged.type === "ask_user_question") {
    orchestrator.onWorkerNeedsAttention(convId, {
      reason: "执行专员向你提问，等你拍板确认。",
      question: tagged.questions || null, attempt,
    });
  }
  orchestrator.onWorkerActivity(convId, attempt);
  for (const event of workerToolEvents(tagged)) {
    orchestrator.recordWorkerStep(convId, event.name, event.input, { ...event, attempt });
  }
}

const send = (obj) => {
  if (deletedHistoryConversationIds.has(agentContext.getStore()?.conversationId)) return;
  const tagged = tagAgentEvent(obj);
  const context = session.activeForegroundDeliveryContext;
  if (tagged?.type === "error" && context && tagged.userMessageId === context.requestId) {
    context.turnError = String(tagged.text || tagged.message || "执行失败");
  }
  if (tagged?.type === "result" && tagged.usage && tagged.conversationId === STRATEGIST_CONVERSATION_ID) {
    const tokens = extractUsageInputTokens(tagged.usage);
    if (tokens > 0) session.lastInputTokens = tokens;
  }
  if (context?.reportReceipt && tagged?.userMessageId === context.requestId) {
    // 自动汇报已经有工单数据。模型报错时，在当前回合直接交付，避免重复调模型。
    if (tagged.type === "error") return;
    if (tagged.type === "result" || tagged.type === "done" || tagged.type === "stopped") {
      const failed = context.turnError || tagged.is_error || tagged.status === "partial"
        || tagged.subtype?.startsWith("error_") || tagged.type === "stopped";
      context.reportHasText ||= Boolean(session.activeAssistantHistoryMessage?.text?.trim());
      if (!context.usedReportFallback && (failed || !context.reportHasText)) {
        send({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: context.reportFallbackText }] },
        });
        context.usedReportFallback = true;
      }
      if (tagged.type === "result" && failed) return;
    }
  }
  try {
    persistOutboundAgentEvent(tagged);
  } catch (error) {
    if (!context?.workerAttempt && !context?.reportReceipt) throw error;
    context.historyError = String(error?.message || error);
    deliver({ type: "ticket_action_error", error: context.historyError });
  }
  observeOrchestratorEvent(tagged, context);
  deliver(tagged);
};

const CLIENT_REQUEST_STATE_MAX = 500;
const clientRequestStates = new Map();

function getClientRequestId(msg) {
  if (msg?.userMessageId == null || String(msg.userMessageId).trim() === "") return null;
  return normalizeHistoryId(String(msg.userMessageId));
}

function rememberClientRequest(requestId, state) {
  if (!requestId) return;
  clientRequestStates.set(requestId, { state, updatedAt: Date.now(), conversationId: agentContext.getStore()?.conversationId ?? null });
  if (clientRequestStates.size <= CLIENT_REQUEST_STATE_MAX) return;
  for (const [id, entry] of clientRequestStates) {
    if (id === session.activeForegroundRequestId || entry.state === "queued" || entry.state === "running") continue;
    clientRequestStates.delete(id);
    if (clientRequestStates.size <= CLIENT_REQUEST_STATE_MAX) break;
  }
}

function clearConversationEventState(conversationId) {
  for (const [taskId, owner] of taskEventOwners) {
    if (owner.conversationId !== conversationId) continue;
    clearTimeout(taskEventOwnerTimers.get(taskId));
    taskEventOwnerTimers.delete(taskId);
    taskEventOwners.delete(taskId);
  }
  for (const [requestId, entry] of clientRequestStates) {
    if (entry.conversationId === conversationId) clientRequestStates.delete(requestId);
  }
  detachedBuffer = detachedBuffer.filter(event => event.conversationId !== conversationId);
}

function acknowledgeClientRequest(requestId, state) {
  if (!requestId) return;
  deliver({ type: "request_ack", userMessageId: requestId, state });
}

let sessionsSnapshotPending = null;

/**
 * 告诉前端现在有哪几个对话在跑、哪几个在等你回话。
 *
 * run_attached 只报一个「主要」的对话，那是单会话时代的协议；多开之后前端要
 * 在会话列表上标状态点，需要的是全集。分成两条事件是为了老逻辑不用改。
 *
 * 刻意不当场算 runningIds，而是推迟到这一拍结束：所有调用点都在「一轮刚结束」
 * 的收尾代码里，而收尾是分好几步走完的——completeClientRequest 跑完之后，才轮到
 * claudeTurnCompletionPending 归零（finishClaudeTurn）和 abortCtrl 归零（三家
 * provider 的 finally）。当场算，这两个字段还是「忙」，刚跑完的对话就被报成在跑。
 *
 * 而这偏偏是那一轮的最后一条快照，之后再没人来纠正：前端切回那个对话，看到的是
 * 一个永远转圈、发送键还卡在「停止」的界面。推迟一拍读到的才是终态，而且顺带把
 * 一轮里的多次调用合并成一条。
 */
function deliverSessionsSnapshot() {
  if (sessionsSnapshotPending) return;
  sessionsSnapshotPending = setImmediate(() => {
    sessionsSnapshotPending = null;
    const running = sessions.runningIds();
    deliver({
      type: "sessions_snapshot",
      limit: MAX_CONCURRENT_CONVERSATIONS,
      running,
      // 「需要你回话」比「正在跑」更该抢注意力：它卡住了，不点就一直卡着
      awaiting: running.filter(id => sessions.peek(id)?.pendingAskUserQuestion),
    });
  });
}

function startClientRequest(requestId, conversationId, meta = null) {
  session.activeForegroundRequestId = requestId;
  session.activeForegroundConversationId = conversationId;
  rememberClientRequest(requestId, "running");
  acknowledgeClientRequest(requestId, "running");
  deliver({
    type: "request_started",
    userMessageId: requestId,
    conversationId,
    ...(meta?.displayText ? { displayText: meta.displayText } : {}),
    ...(meta?.sourceChannel ? { sourceChannel: meta.sourceChannel } : {}),
  });
  deliverSessionsSnapshot();
}

function handleOrchestratorTurnCompleted(state, context) {
  if (!context) return;
  const { conversationId, requestId } = context;
  let output = "";
  if (context.turnComplete || context.workerAttempt) {
    const conv = readHistory().find(item => item.id === conversationId);
    output = (conv?.messages || []).filter(item => item.role === "assistant" && item.requestId === requestId)
      .map(item => item.text).filter(Boolean).join("\n");
  }
  const errText = context.historyError || context.turnError || null;
  context.turnComplete?.({
    state,
    output,
    error: errText,
    dispatchedTickets: context.dispatchedTickets || [],
    usedReportFallback: context.usedReportFallback,
  });
  context.reportReceipt?.(!context.historyError && (
    context.usedReportFallback || (state === "complete" && !context.turnError && Boolean(output.trim()))
  ));
  if (conversationId === STRATEGIST_CONVERSATION_ID && !context.workerAttempt) {
    // 后台工单自动汇报轮（context.reportReceipt）只推送最新水位，不立刻触发自动重置，把汇报留给用户先看
    const allowAuto = state === "complete" && !context.historyError && !context.reportReceipt;
    queueMicrotask(() => maybeAutoCompactStrategist(allowAuto));
  }
  if (!context.workerAttempt) return;
  const status = state === "stopped" ? "stopped"
    : state === "partial" || context.historyError ? "partial"
    : state === "complete" ? "completed" : "failed";
  orchestrator.onWorkerSettled(conversationId, {
    attempt: context.workerAttempt, status, output,
    error: errText || (status === "failed" ? "执行失败，请进入现场查看详情。" : null),
  });
}

function completeClientRequest(state, requestId = session.activeForegroundRequestId) {
  const completedDeliveryContext = session.activeForegroundDeliveryContext?.requestId === requestId
    ? session.activeForegroundDeliveryContext : null;
  if (requestId) rememberClientRequest(requestId, state);
  if (session.activeForegroundRequestId === requestId) {
    session.activeForegroundRequestId = null;
    session.activeForegroundConversationId = null;
  }
  if (completedDeliveryContext) session.activeForegroundDeliveryContext = null;
  deliverSessionsSnapshot();
  handleOrchestratorTurnCompleted(state, completedDeliveryContext);
}

const FORWARDED_CLAUDE_SYSTEM_EVENTS = new Set([
  "api_retry",
  "status",
  "session_state_changed",
  "task_started",
  "task_progress",
  "task_updated",
  "task_notification",
]);

const steeringQueue = new SteeringQueue();

function steeringItemForConversation(id, conversationId) {
  const item = steeringQueue.get(id);
  return item && item.conversationId === historyIdOrNull(conversationId) ? item : null;
}

function steeringEventItem(item) {
  const ownerItems = steeringQueue.snapshot(item.ownerToken);
  return {
    userMessageId: item.userMessageId,
    conversationId: item.conversationId,
    position: ownerItems.findIndex(entry => entry.userMessageId === item.userMessageId) + 1,
    displayText: item.displayText,
    composerText: item.msg?.composerText ?? item.displayText,
    delivery: item.delivery,
    paused: item.paused === true,
    claimed: item.state === "claimed",
    ...(item.reason ? { reason: item.reason } : {}),
  };
}

function deliverSteeringQueued(item) {
  deliver({ type: "steering_queued", ...steeringEventItem(item) });
}

function removeFallbackPrompt(item) {
  const index = session.queuedClientPrompts.findIndex(prompt => (
    prompt === item.msg || getClientRequestId(prompt) === item.userMessageId
  ));
  if (index >= 0) session.queuedClientPrompts.splice(index, 1);
}

function syncFallbackPromptOrder(ownerToken) {
  const ordered = steeringQueue.snapshot(ownerToken)
    .filter(item => item.delivery === "next_turn" && item.state === "queued" && !item.paused)
    .map(item => item.msg);
  if (ordered.length === 0) return;
  let cursor = 0;
  for (let index = 0; index < session.queuedClientPrompts.length; index += 1) {
    const item = steeringQueue.get(getClientRequestId(session.queuedClientPrompts[index]));
    if (item?.ownerToken !== ownerToken || item.delivery !== "next_turn") continue;
    session.queuedClientPrompts[index] = ordered[cursor++];
  }
}

function pauseSteeringOwner(ownerToken, reason = "stopped") {
  if (!ownerToken) return [];
  const paused = steeringQueue.pauseOwner(ownerToken);
  for (const item of paused) removeFallbackPrompt(item);
  if (paused.length > 0) {
    deliver({
      type: "steering_paused",
      conversationId: paused[0].conversationId,
      userMessageIds: paused.map(item => item.userMessageId),
      reason,
    });
  }
  return paused;
}

function fallbackUnappliedSteering(ownerToken, reason) {
  if (!ownerToken) return;
  for (const item of steeringQueue.snapshot(ownerToken)) {
    if (item.state !== "queued" || item.paused || item.delivery !== "steer") continue;
    steeringQueue.update(item.userMessageId, { delivery: "next_turn", reason }, ownerToken);
    if (!session.queuedClientPrompts.includes(item.msg)) session.queuedClientPrompts.push(item.msg);
    deliver({ type: "steering_updated", ...steeringEventItem(item) });
  }
}

function buildClaudeUserMessage(msg) {
  const content = [];
  const images = msg.images ?? (msg.image ? [msg.image] : []);
  for (const img of images) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.data },
    });
  }
  content.push({ type: "text", text: msg.prompt });
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    priority: "next",
  };
}

function clientRuntimeKey(msg, provider, profile, schedulerScope) {
  return crypto.createHash("sha256").update(JSON.stringify({
    provider,
    profileId: profile?.id ?? null,
    baseUrl: profile?.baseUrl ?? null,
    apiKey: profile?.apiKey ?? null,
    opusModel: profile?.opusModel ?? null,
    sonnetModel: profile?.sonnetModel ?? null,
    haikuModel: profile?.haikuModel ?? null,
    cwd: resolveAllowedCwd(msg.cwd),
    permissionMode: PERMISSION_MODES.has(msg.permissionMode) ? msg.permissionMode : DEFAULT_PERMISSION_MODE,
    effort: reasoningEffort(msg.effort, provider),
    ...(provider === "codex" ? { codexSpeed: codexServiceTier(msg.codexSpeed) } : {}),
    model: msg.model ?? null,
    schedulerScope,
  })).digest("hex");
}

function isClaudeToolResultEvent(event) {
  if (event?.type !== "user" || event.parent_tool_use_id) return false;
  const content = event.message?.content ?? event.content;
  return Array.isArray(content) && content.some(block => (
    block?.type === "tool_result" || block?.type === "mcp_tool_result"
  ));
}

function applyNextCodexSteering(safePoint) {
  const owner = sessions.current();
  const context = owner.activeForegroundDeliveryContext;
  const ac = owner.abortCtrl;
  if (!CODEX_USE_PERSISTENT || context?.provider !== "codex" || !ac || ac.signal.aborted
    || !owner.hasCodexRuntime || !owner.codexRuntime.turnId || owner.codexSteeringPromise
    || steeringQueue.snapshot(context.ownerToken).some(item => item.state === "claimed")) return;
  const runtime = owner.codexRuntime;
  const claim = steeringQueue.claimNext(context.ownerToken, item => (
    item.delivery === "steer" && item.provider === "codex" && item.conversationId === context.conversationId
  ));
  if (!claim) return;
  const { item, claimToken } = claim;
  deliver({ type: "steering_updated", ...steeringEventItem(item) });
  const promise = (async () => {
    await Promise.resolve(); // assign the owner promise before any preparation can fail
    try {
      const input = [];
      for (const image of item.msg.images ?? (item.msg.image ? [item.msg.image] : [])) {
        const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" })[image.mediaType] || "png";
        const path = join(DATA_DIR, `codex-steer-${crypto.randomBytes(10).toString("hex")}.${ext}`);
        writeFileSync(path, Buffer.from(image.data, "base64"));
        (context.steeringImagePaths ??= []).push(path);
        input.push({ type: "localImage", path });
      }
      input.push({ type: "text", text: item.msg.prompt });
      await runtime.steerTurn({
        input, expectedTurnId: runtime.turnId, clientUserMessageId: item.userMessageId,
        onApplied: () => {
          const applied = steeringQueue.commitClaim(item.userMessageId, claimToken);
          if (!applied) return; // reset removed this claim; do not resurrect its history
          finalizeActiveAssistantHistory("complete");
          beginServerConversationFromClient(item.msg);
          rememberClientRequest(item.userMessageId, "steering_applied");
          acknowledgeClientRequest(item.userMessageId, "steering_applied");
          deliver({ type: "steering_applied", userMessageId: item.userMessageId,
            conversationId: item.conversationId, displayText: item.displayText, safePoint });
        },
      });
    } catch (error) {
      const paused = ac.signal.aborted || !error.codexSteerRejected || error.codexSteerUncertain;
      const released = steeringQueue.releaseClaim(item.userMessageId, claimToken, { paused: Boolean(paused) });
      if (released) {
        if (paused) {
          deliver({ type: "steering_paused", conversationId: item.conversationId,
            userMessageIds: [item.userMessageId], reason: ac.signal.aborted ? "stopped" : "delivery_confirmation_failed" });
        } else {
          steeringQueue.update(item.userMessageId, { delivery: "next_turn", reason: "native_turn_no_longer_available" }, item.ownerToken);
          owner.queuedClientPrompts.push(item.msg);
          deliver({ type: "steering_updated", ...steeringEventItem(released) });
        }
      }
    } finally {
      if (owner.codexSteeringPromise === promise) owner.codexSteeringPromise = null;
      if (owner.activeForegroundDeliveryContext === context && !ac.signal.aborted) applyNextCodexSteering("input_consumed");
      scheduleQueuedClientPromptDrain(0, owner);
    }
  })();
  owner.codexSteeringPromise = promise;
}

function applyNextClaudeSteering(safePoint) {
  const context = session.activeForegroundDeliveryContext;
  if (
    !context
    || context.provider !== "claude"
    || session.claudeStopRequested
    || !session.claudeTurnCompletionPending
    || !session.claudeRuntime.started
    || session.claudeRuntimeConversationId !== context.conversationId
  ) {
    return false;
  }
  const claim = steeringQueue.claimNext(
    context.ownerToken,
    item => item.delivery === "steer" && item.conversationId === context.conversationId,
  );
  if (!claim) return false;
  const { item, claimToken } = claim;
  try {
    // One persisted assistant segment must end before the steering user message.
    // The SDK event pump awaits this callback, so no continued assistant event can
    // race into the gap before beginServerConversationFromClient reopens history.
    finalizeActiveAssistantHistory("complete");
    beginServerConversationFromClient(item.msg);
    session.claudeRuntime.send(buildClaudeUserMessage(item.msg));
    const applied = steeringQueue.commitClaim(item.userMessageId, claimToken);
    if (!applied) return false;
    rememberClientRequest(item.userMessageId, "steering_applied");
    acknowledgeClientRequest(item.userMessageId, "steering_applied");
    deliver({
      type: "steering_applied",
      userMessageId: item.userMessageId,
      conversationId: item.conversationId,
      displayText: item.displayText,
      safePoint,
    });
    return true;
  } catch (error) {
    steeringQueue.releaseClaim(item.userMessageId, claimToken, { paused: true });
    deliver({
      type: "steering_paused",
      conversationId: item.conversationId,
      userMessageIds: [item.userMessageId],
      reason: "runtime_send_failed",
    });
    console.error("[Web Agent] Failed to apply steering message:", error);
    return false;
  }
}

/**
 * 清掉排着的插话。
 *
 * @param {string|null} conversationId 只清这一个对话的；给不出来时才全清。
 *   /clear 必须带上：steeringQueue 是全局一份，无差别清空会把别的对话排着的
 *   消息一起扔掉——那些消息再也不会发出去，而用户根本没在那个窗口里动过手。
 */
function clearAllSteering(reason, conversationId = null) {
  const removed = conversationId
    ? steeringQueue.removeConversation(conversationId)
    : [...new Set(steeringQueue.snapshot().map(item => item.ownerToken))]
        .flatMap(ownerToken => steeringQueue.removeOwner(ownerToken));
  for (const item of removed) {
    removeFallbackPrompt(item);
    rememberClientRequest(item.userMessageId, "stopped");
    deliver({
      type: "steering_removed",
      userMessageId: item.userMessageId,
      conversationId: item.conversationId,
      reason,
    });
  }
}

function scheduleQueuedClientPromptDrain(delayMs = 0, targetSession = sessions.current()) {
  if (targetSession.disposed) return;
  // Never replace the task-wake grace timer with an earlier callback that can
  // only return. This used to strand queued prompts forever after auto-wake.
  const graceDelay = Math.max(0, targetSession.claudeTaskWakeGraceUntil - Date.now() + 10);
  const effectiveDelay = Math.max(delayMs, graceDelay);
  clearTimeout(targetSession.queuedClientPromptDrainTimer);
  targetSession.queuedClientPromptDrainTimer = setTimeout(() => {
    targetSession.queuedClientPromptDrainTimer = null;
    if (!targetSession.disposed) activeQueuedPromptDrainer?.(targetSession);
  }, effectiveDelay);
}

function isThinkingSignatureError(error) {
  const text = String(error);
  return text.includes("signature") && text.includes("thinking");
}

// 回合终止依赖 SDK 的 session_state_changed/idle，而该事件是 opt-in 的（见
// buildAgentEnv）。上一次它静默失效时没有任何报错、日志或测试失败，只有用户
// 手动发第二条消息才暴露。看门狗把这种失效变成可见信号：result 之后短时间内
// 没等到 idle 就告警。纯观察，不改变回合行为。
const TURN_IDLE_WATCHDOG_MS = 3_000;

function clearTurnIdleWatchdog() {
  clearTimeout(session.turnIdleWatchdog);
  session.turnIdleWatchdog = null;
}

function armTurnIdleWatchdog() {
  clearTurnIdleWatchdog();
  if (!session.claudeTurnCompletionPending) return;
  const epoch = session.claudeTurnEpoch;
  session.turnIdleWatchdog = setTimeout(() => {
    session.turnIdleWatchdog = null;
    // 回合已经换代或已结束 → 不是失效，是正常时序
    if (epoch !== session.claudeTurnEpoch || !session.claudeTurnCompletionPending) return;
    console.warn(
      `[Web Agent] result 后 ${TURN_IDLE_WATCHDOG_MS}ms 未收到 session_state_changed/idle：`
      + "本轮无法结束，后续消息将被排队。检查 SDK 是否仍支持 "
      + "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1（见 buildAgentEnv）。"
    );
  }, TURN_IDLE_WATCHDOG_MS);
  session.turnIdleWatchdog.unref?.();
}

function finishClaudeTurn(state = null) {
  clearTurnIdleWatchdog();
  if (!session.claudeTurnCompletionPending) return;
  const wasStopped = session.claudeStopRequested;
  const completedRequestId = session.activeForegroundRequestId;
  const completedOwnerToken = session.activeForegroundDeliveryContext?.ownerToken ?? null;
  if (wasStopped) pauseSteeringOwner(completedOwnerToken);
  else fallbackUnappliedSteering(completedOwnerToken, "runtime_finished_before_safe_point");
  // Emit the terminal event while the run is still marked active so a detached
  // desktop WebView buffers it and cannot reconnect stuck in generating state.
  clearPendingAskUserQuestion("request finished");
  send({ type: wasStopped ? "stopped" : "done" });
  const context = session.activeForegroundDeliveryContext;
  completeClientRequest(wasStopped ? "stopped" : (state || (context?.turnError ? "error" : "complete")), completedRequestId);
  session.claudeTurnCompletionPending = false;
  session.claudeStopRequested = false;
  session.claudeRecoveryContext = null;
  session.claudeErrorHandled = false;
  scheduleQueuedClientPromptDrain();
}

function currentClaudePump() {
  const attempt = agentContext.getStore()?.workerAttempt;
  return !attempt || attempt === session.activeForegroundDeliveryContext?.workerAttempt;
}

async function handlePersistentClaudeEvent(ev) {
  if (!currentClaudePump()) return;
  const taskOwner = ensureTaskEventOwner(ev);
  const terminalTaskUpdate = ev.type === "system"
    && ev.subtype === "task_updated"
    && ["completed", "failed", "killed"].includes(ev.patch?.status);
  if (ev.type === "system" && ev.subtype === "task_notification") {
    setClaudeAutoWakeOwner(taskOwner);
  }
  if (ev.type === "system" && ev.subtype === "init") {
    if (session.claudeRuntimeConversationId) session.activeHistoryConversationId = session.claudeRuntimeConversationId;
    saveSession(ev.session_id, session.claudeRuntimeRoute?.profileId ?? null);
    send({ type: "session", sessionId: ev.session_id, provider: "claude" });
    rememberSdkSkills("claude", ev);
    // 发给前端的是磁盘 ∪ SDK 的完整列表，跟 sendSkillInit 一致，避免菜单内容来回跳。
    const skills = skillsForProvider("claude");
    send({
      type: "system",
      subtype: "init",
      provider: "claude",
      slash_commands: skills,
      skills,
    });
    return;
  }

  if (ev.type === "system") {
    if (ev.subtype === "task_notification" || terminalTaskUpdate) {
      // A completed background task can immediately inject a synthetic message
      // and wake the model. Keep restart deferral active across that tiny gap.
      session.claudeTaskWakeGraceUntil = Date.now() + 5_000;
      scheduleQueuedClientPromptDrain(5_050);
    }
    if (
      ev.subtype === "session_state_changed"
      && ev.state !== "idle"
      && !session.claudeTurnCompletionPending
    ) {
      if (session.claudeRuntimeConversationId) session.activeHistoryConversationId = session.claudeRuntimeConversationId;
      session.claudeTurnCompletionPending = true;
      session.claudeStopRequested = false;
      session.claudeErrorHandled = false;
      session.activeHistoryTurnOpen = true;
      session.activeHistoryTurnConversationId = session.claudeRuntimeConversationId;
      session.activeAssistantHistoryMessage = null;
      // 后台任务唤醒、没有用户消息带路的这一段，归到 runtime 正在替它跑的那条路
      session.activeHistoryRoute = session.claudeRuntimeRoute ?? session.activeHistoryRoute;
    }
    if (FORWARDED_CLAUDE_SYSTEM_EVENTS.has(ev.subtype)) send(ev);
    if (ev.subtype === "session_state_changed" && ev.state === "idle") {
      if (!applyNextClaudeSteering("idle")) finishClaudeTurn();
    }
    return;
  }

  if (ev.type === "result" && !ev.origin && (ev.is_error || ev.subtype?.startsWith("error_"))) {
    const context = session.activeForegroundDeliveryContext;
    if (context) context.turnError = (ev.errors || []).join("\n") || ev.result || "Claude 回合执行失败";
  }
  send(ev);
  if (isClaudeToolResultEvent(ev)) applyNextClaudeSteering("tool_result");
  // origin 非空表示这条 result 来自后台任务的自动续写，不是用户轮的收尾，
  // 此时前台轮可能仍在正常运行 —— 不进入看门狗，避免误报。
  if (ev.type === "result" && !ev.origin) armTurnIdleWatchdog();
}

async function handlePersistentClaudeError(error) {
  if (!currentClaudePump()) return;
  const recovery = session.claudeRecoveryContext;
  if (
    session.claudeTurnCompletionPending
    && !session.claudeStopRequested
    && !session.activeForegroundDeliveryContext?.workerAttempt
    && recovery
    && !recovery.attempted
    && isThinkingSignatureError(error)
  ) {
    const message = recovery.buildMessage();
    if (message) {
      recovery.attempted = true;
      clearSession();
      const options = { ...recovery.options };
      delete options.resume;
      session.claudePendingRecovery = {
        message,
        options,
        signature: recovery.signature,
        conversationId: recovery.conversationId,
        route: recovery.route ?? null,
      };
      console.warn("[Web Agent] Thinking-signature error; recovering with text-injected history.");
      return;
    }
  }

  session.claudeErrorHandled = true;
  if (session.claudeStopRequested || error?.name === "AbortError") {
    session.claudeStopRequested = true;
  } else {
    send({ type: "error", text: String(error) });
  }
  if (!session.activeForegroundDeliveryContext?.workerAttempt) finishClaudeTurn("error");
}

async function handlePersistentClaudeClose({ error } = {}) {
  if (!currentClaudePump()) return;
  const recovery = session.claudePendingRecovery;
  session.claudePendingRecovery = null;
  if (recovery) {
    try {
      const recoveryConversationId = recovery.conversationId ?? session.claudeRuntimeConversationId;
      session.claudeRuntime.start(recovery.options, { conversationId: recoveryConversationId });
      noteClaudeRuntimeStarted(recovery.signature, recoveryConversationId, recovery.options, recovery.route);
      session.claudeRuntime.send(recovery.message);
      return;
    } catch (error) {
      send({ type: "error", text: String(error) });
    }
  }
  forgetClaudeRuntimeBinding();
  if (!session.claudeTurnCompletionPending) return;
  const context = session.activeForegroundDeliveryContext;
  if (context?.reportReceipt || context?.workerAttempt) {
    const uncertain = context.workerAttempt && !error && !context.turnError;
    if (!session.claudeStopRequested && !context.turnError) {
      send({ type: "error", text: String(error || "运行器在回合确认完成前退出") });
    }
    finishClaudeTurn(uncertain ? "partial" : "error");
  } else if (!session.claudeErrorHandled) finishClaudeTurn();
}


/** 指定对话的前台回合还在跑吗。同样不碰懒创建的 claudeRuntime getter。 */
function foregroundActiveFor(candidate) {
  if (!candidate) return false;
  return Boolean(
    candidate.abortCtrl
    || candidate.codexSteeringPromise
    || (candidate.hasCodexRuntime && candidate.codexRuntime.busy)
    || candidate.claudeTurnCompletionPending
    || (candidate.hasClaudeRuntime && candidate.claudeRuntime.foregroundRunning)
    || candidate.pendingAskUserQuestion
  );
}

function isForegroundRunActive() {
  return foregroundActiveFor(session);
}

/**
 * 客户端重连时该「附着」到哪个对话。
 *
 * run_attached 是单会话时代的协议，只报一个。多开之后可能有好几个在跑，这里挑
 * 最该被恢复成「正在生成」的那个：有前台请求的 > 有排队消息的 > 随便一个在跑的。
 * 完整的会话列表由 sessions_snapshot 另发一条，这条保持原样。
 */
function pickAttachSession() {
  const running = sessions.runningIds().map(id => sessions.peek(id)).filter(Boolean);
  return running.find(s => s.activeForegroundRequestId)
    ?? running.find(s => s.queuedClientPrompts.length > 0)
    ?? running[0]
    ?? sessions.ambient;
}

function shouldQueueClientPrompt(candidate = sessions.current()) {
  return foregroundActiveFor(candidate) || Date.now() < candidate.claudeTaskWakeGraceUntil;
}

/**
 * 指定的那个对话还在干活吗。
 *
 * 并发上限数的就是它。刻意不读 candidate.claudeRuntime——那是个懒创建的
 * getter，光是问一句「你忙吗」不该顺手给它起一个 SDK 子进程。
 */
function sessionIsBusy(candidate) {
  if (!candidate) return false;
  return Boolean(
    candidate.abortCtrl
    || candidate.codexSteeringPromise
    || (candidate.hasCodexRuntime && candidate.codexRuntime.busy)
    || candidate.activeForegroundRequestId
    || candidate.claudeTurnCompletionPending
    || (candidate.hasClaudeRuntime && candidate.claudeRuntime.running)
    || candidate.pendingAskUserQuestion
    || candidate.queuedClientPrompts.length > 0
    || steeringQueue.snapshot().some(item => (
      item.conversationId === candidate.conversationId && item.state === "queued" && !item.paused
    ))
    || Date.now() < candidate.claudeTaskWakeGraceUntil
  );
}

/** 整个进程还有没有活儿——任何一个对话在跑都算。 */
function isAgentWorkActive() {
  // 子任务追问不占前台回合，但同样是在跑的活：重启前要等它，断线时要缓冲它的事件
  return sessions.runningCount > 0 || sessionIsBusy(sessions.ambient) || SUBTASK_FOLLOWUPS.size > 0;
}

function isAgentRunActive() {
  return isAgentWorkActive() || Boolean(getActiveRestartLease());
}

const clearPendingAskUserQuestion = (reason = "cancelled") => {
    if (!session.pendingAskUserQuestion) return;
    const pending = session.pendingAskUserQuestion;
    session.pendingAskUserQuestion = null;
    pending.cleanup?.();
    pending.reject(makeAbortError(reason));
    send({ type: "ask_user_question_cancelled", requestId: pending.requestId, reason });
  };

  const waitForAskUserQuestionAnswer = (input, context = {}) => {
    const questions = normalizeAskUserQuestions(input);
    if (questions.length === 0) {
      return Promise.reject(new Error("AskUserQuestion request is missing questions/options"));
    }
    clearPendingAskUserQuestion("new question replaced the previous question");

    const requestId = crypto.randomUUID();
    send({
      type: "ask_user_question",
      requestId,
      toolUseID: context.toolUseID ?? null,
      questions,
    });

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (session.pendingAskUserQuestion?.requestId !== requestId) return;
        session.pendingAskUserQuestion = null;
        reject(makeAbortError("user input cancelled"));
        send({ type: "ask_user_question_cancelled", requestId, reason: "aborted" });
      };
      const signal = context.signal;
      if (signal?.aborted) {
        reject(makeAbortError("user input cancelled"));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      session.pendingAskUserQuestion = {
        requestId,
        questions,
        toolUseID: context.toolUseID ?? null,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
        reject,
        resolve: (payload = {}) => {
          if (session.pendingAskUserQuestion?.requestId !== requestId) return;
          session.pendingAskUserQuestion = null;
          signal?.removeEventListener("abort", onAbort);
          const rawAnswers = payload && typeof payload.answers === "object" && payload.answers !== null
            ? payload.answers
            : {};
          const answers = {};
          for (const question of questions) {
            const raw = rawAnswers[question.question];
            const value = Array.isArray(raw)
              ? raw.map(v => String(v ?? "").trim()).filter(Boolean).join(", ")
              : String(raw ?? "").trim();
            if (value) answers[question.question] = value;
          }
          const response = typeof payload.response === "string" ? payload.response.trim() : "";
          if (Object.keys(answers).length === 0 && !response) {
            reject(new Error("No valid answer received"));
            return;
          }
          resolve({ questions, answers, response });
        },
      };
    });
  };

wss.on("connection", (ws) => {
  ws.on("error", (err) => {
    console.error("[ws] socket error:", err?.message || err);
    try { ws.terminate(); } catch { }
  });
  // Last connection wins; any previous socket is stale (single-user desktop app).
  const previousWs = activeWs;
  activeWs = ws;
  if (previousWs && previousWs !== ws && previousWs.readyState === previousWs.OPEN) {
    previousWs.close(1000, "replaced by newer connection");
  }

  // Application-level heartbeat: browser JS can't observe protocol-level pings,
  // so send a JSON ping the frontend can use to detect a silently dead socket.
  const pingTimer = setInterval(() => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "ping" }));
  }, 30_000);

  // Send the persisted default first; the browser sends a profile-specific refresh
  // after it loads its local activeProfileId.
  sendSkillInit(send, getActiveProfile(readProfiles())?.provider);

  /* Reattach to an in-flight run: restore the generating UI, replay whatever
     happened while detached, and re-show a still-unanswered question.

     这段跑在连接回调里，没有会话上下文——`session` 代理在这儿会落到 ambient，
     而真正在跑的是某个具体对话。所以显式挑一个附着目标，不走代理。 */
  const attachSession = pickAttachSession();
  const queuedAttachRequestId = getClientRequestId(attachSession.queuedClientPrompts[0]);
  const attachedRequestId = attachSession.activeForegroundRequestId || queuedAttachRequestId;
  const queuedAttachConversationId = attachSession.queuedClientPrompts[0]?.conversationId
    ? normalizeHistoryId(attachSession.queuedClientPrompts[0].conversationId)
    : null;
  const attachedConversationId = attachSession.activeForegroundConversationId
    || attachSession.conversationId
    || queuedAttachConversationId;
  const reattachRunning = foregroundActiveFor(attachSession) || Boolean(attachedRequestId);
  if (isAgentRunActive() || detachedBuffer.length > 0) {
    const backlog = detachedBuffer;
    detachedBuffer = [];
    const questionsInBacklog = new Set();
    for (const obj of backlog) {
      // ambient 发出的事件本来就没有 conversationId，键要能容下它，
      // 否则下面那轮补投会把 backlog 里已经有的那条再发一遍
      if (obj?.type === "ask_user_question" && obj.requestId) {
        questionsInBacklog.add(`${obj.conversationId ?? ""}:${obj.requestId}`);
      }
      deliver(obj);
    }
    /* ambient 不在 _sessions 里，runningIds() 扫不到它。没带 conversationId 的
       回合——进程刚起来从磁盘恢复的 sessionId、微信链路——问的那一句就落在它
       身上。漏掉的话重连后前端收不到任何提示，界面停在等待，而人根本不知道
       它在等你回话。 */
    const pendingQuestionOwners = [
      ...sessions.runningIds().map(id => [id, sessions.peek(id)]),
      [null, sessions.ambient],
    ];
    for (const [conversationId, candidate] of pendingQuestionOwners) {
      const pending = candidate?.pendingAskUserQuestion;
      if (!pending) continue;
      if (questionsInBacklog.has(`${conversationId ?? ""}:${pending.requestId}`)) continue;
      deliver({
        type: "ask_user_question",
        // 有归属就带上；ambient 那条保持无归属，前端会把它落到当前视图
        ...(conversationId ? { conversationId } : {}),
        requestId: pending.requestId,
        toolUseID: pending.toolUseID ?? null,
        questions: pending.questions,
      });
    }
  }
  // Replay events under their original owner first, then publish the current
  // foreground/queued snapshot. This prevents old backlog from being mistaken
  // for the newly attached request.
  deliver({
    type: "run_attached",
    running: reattachRunning,
    userMessageId: attachedRequestId,
    conversationId: attachedConversationId,
  });
  deliver({
    type: "steering_snapshot",
    items: [
      ...steeringQueue.snapshot().map(steeringEventItem),
      ...ticketStore.list({ status: ["queued", "running", "needs_attention", "failed", "partial", "interrupted"], limit: Infinity })
        .flatMap(ticket => (ticket.execution.pendingInstructions || []).filter(entry => entry.steering)
          .map((entry, index) => ticketSteeringEvent(ticket, entry, index))),
    ],
  });
  deliverSessionsSnapshot();
  orchestrator.pushTicketsSnapshot(null, { replace: true });
  deliver({ type: "strategist_context", conversationId: STRATEGIST_CONVERSATION_ID, ...getStrategistContextStatus() });

  const drainThisConnection = (targetSession) => {
    if (activeWs !== ws) return;
    drainQueuedPromptsForSession(targetSession);
  };
  ws.on("message", (raw) => {
    if (activeWs !== ws) return;
    handleAgentMessage(raw, false);
  });
  activeQueuedPromptDrainer = drainThisConnection;
  for (const id of sessions.runningIds()) {
    const targetSession = sessions.peek(id);
    if (targetSession?.queuedClientPrompts.length) scheduleQueuedClientPromptDrain(0, targetSession);
  }
  if (sessions.ambient.queuedClientPrompts.length) scheduleQueuedClientPromptDrain(0, sessions.ambient);

  ws.on("close", () => {
    clearInterval(pingTimer);
    if (activeWs === ws) {
      activeWs = null;
      if (activeQueuedPromptDrainer === drainThisConnection) activeQueuedPromptDrainer = drainQueuedPromptsForSession;
      // Do NOT abort or clear the pending question: the run keeps going in the
      // background and reattaches when the client reconnects.
      if (isAgentRunActive()) {
        console.log("[Web Agent] Client detached; run continues in background, events buffered until reconnect.");
      }
    }
  });
});

function drainQueuedPromptsForSession(targetSession) {
  if (!targetSession || shouldQueueClientPrompt(targetSession) || targetSession.queuedClientPrompts.length === 0) return;
  const next = targetSession.queuedClientPrompts.shift();
  handleAgentMessage(next, true);
}

// 后台任务与军师回报在没有前端 WebSocket 连接时也需要能正常消费队列
activeQueuedPromptDrainer = drainQueuedPromptsForSession;

function dispatchInternalAgentMessage(msg) {
  return handleAgentMessage({ ...msg, [INTERNAL_AGENT_MESSAGE]: true }, false);
}

function ticketAction(action, ticketId, conversationId) {
  return Promise.resolve().then(action).then(result => {
    if (!result?.ok) deliver({ type: "ticket_action_error", ticketId, conversationId, error: result?.error || "工单操作失败" });
    return result;
  }).catch(error => {
    deliver({ type: "ticket_action_error", ticketId, conversationId, error: String(error?.message || error) });
    return { ok: false, error: String(error?.message || error) };
  });
}

function ticketSteeringEvent(ticket, entry, index) {
  return {
    userMessageId: entry.requestId,
    conversationId: ticket.workerConversationId,
    displayText: entry.displayText || entry.prompt,
    composerText: entry.composerText || entry.displayText || entry.prompt,
    delivery: "next_turn",
    position: index + 1,
  };
}

function changeTicketSteering(ticket, msg) {
  const id = getClientRequestId(msg);
  const type = msg.type;
  const updated = orchestrator.updatePendingInstructions(ticket.id, entries => {
    if (type === "steering_reorder") {
      const order = Array.isArray(msg.order) ? [...new Set(msg.order.map(historyIdOrNull).filter(Boolean))] : [];
      const byId = new Map(entries.filter(entry => entry.steering).map(entry => [entry.requestId, entry]));
      if (!order.length || order.some(key => !byId.has(key))) return null;
      const keys = new Set(order);
      let index = 0;
      return entries.map(entry => keys.has(entry.requestId) ? byId.get(order[index++]) : entry);
    }
    const entry = entries.find(candidate => candidate.steering && candidate.requestId === id);
    if (!entry) return null;
    if (type === "steering_remove") return entries.filter(candidate => candidate !== entry);
    if (type === "steering_update") {
      const prompt = ticketText.parse(msg.prompt);
      const displayText = ticketText.parse(msg.displayText || prompt);
      const composerText = ticketText.parse(msg.composerText || displayText);
      return entries.map(candidate => candidate === entry ? { ...entry, prompt, displayText, composerText } : candidate);
    }
    return null;
  });
  if (!updated) return false;
  if (type === "steering_remove") {
    rememberClientRequest(id, "stopped");
    deliver({ type: "steering_removed", userMessageId: id, reason: "user_removed" });
  } else if (type === "steering_reorder") {
    deliver({ type: "steering_reordered", order: updated.execution.pendingInstructions.filter(entry => entry.steering).map(entry => entry.requestId) });
  } else {
    const index = updated.execution.pendingInstructions.findIndex(entry => entry.requestId === id);
    deliver({ type: "steering_updated", ...ticketSteeringEvent(updated, updated.execution.pendingInstructions[index], index) });
  }
  return true;
}

function handleAgentMessage(rawOrMsg, fromQueue = false) {
    let msg;
    if (typeof rawOrMsg === "string" || Buffer.isBuffer(rawOrMsg)) {
      try { msg = JSON.parse(String(rawOrMsg)); } catch { return; }
    } else if (rawOrMsg && typeof rawOrMsg === "object") {
      msg = rawOrMsg;
    } else {
      return;
    }

    /* 这条消息属于哪个对话，从它自己身上取——之后整段处理都跑在那个对话的
       上下文里，`session` 代理和事件泵才会落到同一个实例上。带不出 conversationId
       的消息（skills 查询之类）落到 ambient，本来就不属于任何对话。 */
    return agentContext.run({ conversationId: historyIdOrNull(msg.conversationId) }, () => {
    const incomingId = historyIdOrNull(msg.conversationId);
    const internalMessage = msg[INTERNAL_AGENT_MESSAGE] === true;
    const workerTicket = ticketStore.findByWorkerConversationId(incomingId);
    const isStrategistConv = incomingId === STRATEGIST_CONVERSATION_ID;
    const rejectDelivery = error => ({ state: "rejected", error });
    if (!internalMessage) {
      delete msg.workerAttempt;
      delete msg.reportReceipt;
      delete msg.reportFallbackText;
      delete msg.turnComplete;
      delete msg.sourceChannel;
      delete msg.sourcePeer;
      delete msg.wechatContextToken;
      delete msg.workerSystemPrompt;
      delete msg.conversationRole;
    }

    if (msg.type === "tickets_list") {
      orchestrator.pushTicketsSnapshot(null, { replace: true });
      return;
    }

    if (msg.type === "ticket_stop" && msg.ticketId) {
      void ticketAction(() => orchestrator.stopTicket(msg.ticketId), msg.ticketId, incomingId);
      return;
    }

    if (msg.type === "ticket_retry" && msg.ticketId) {
      void ticketAction(() => orchestrator.retryTicket(msg.ticketId), msg.ticketId, incomingId);
      return;
    }

    if (msg.type === "ticket_message" && msg.ticketId && msg.prompt) {
      void ticketAction(() => orchestrator.messageTicket(msg.ticketId, msg.prompt, { fromUser: true }), msg.ticketId, incomingId);
      return;
    }

    if (msg.type === "skills") {
      const profileData = readProfiles();
      if (msg.profileId && profileData.profiles.some(p => p.id === msg.profileId)) {
        profileData.activeProfileId = msg.profileId;
      }
      const activeProfile = getActiveProfile(profileData);
      sendSkillInit(send, activeProfile?.provider ?? msg.provider);
      return;
    }

    if (msg.type === "ask_user_question_response") {
      if (!session.pendingAskUserQuestion || msg.requestId !== session.pendingAskUserQuestion.requestId) {
        send({ type: "ask_user_question_error", requestId: msg.requestId ?? null, text: "This question has expired. Please retry the request." });
        return;
      }
      session.pendingAskUserQuestion.resolve(msg);
      return;
    }

    if (msg.type === "ask_user_question_cancel") {
      clearPendingAskUserQuestion("user cancelled clarification question");
      return;
    }

    if ((incomingId?.startsWith("wrk_") || isStrategistConv) && msg.type === "subtask_followup") {
      deliver({ type: "subtask_error", requestId: msg.requestId, subtaskId: msg.subtaskId, text: "此会话请通过工单执行任务。" });
      return;
    }

    // 子任务页里的追问：自己跑，不进前台回合的排队，也不动主对话的状态
    if (msg.type === "subtask_followup") {
      void runSubtaskFollowup(msg).catch((error) => {
        console.warn("[Web Agent] subtask follow-up failed:", String(error));
        deliver({ type: "subtask_error", conversationId: historyIdOrNull(msg.conversationId), subtaskId: subtaskIdOrNull(msg.subtaskId), requestId: historyIdOrNull(msg.requestId), text: "追问未能完成，请重试。" });
      });
      return;
    }

    if (msg.type === "subtask_snapshot") {
      const id = historyIdOrNull(msg.conversationId);
      const squadId = subtaskIdOrNull(msg.squadId);
      const snapshot = msg.snapshot;
      const conv = id && !deletedHistoryConversationIds.has(id) && readHistory().find(item => item.id === id);
      if (!conv || !squadId || !snapshot || !Array.isArray(snapshot.order) || !Array.isArray(snapshot.state)
          || !Array.isArray(snapshot.labels) || snapshot.order.length > 100 || JSON.stringify(snapshot).length > 500000) return;
      // 自动派发的 MCP 结果能带回 sessionId，但工具处理器拿不到 tool_use_id。
      // 只接受服务端在同一对话、同一账号中刚记录过的 ID，避免把任意会话绑定到卡片。
      const safeSnapshot = structuredClone(snapshot);
      for (const entry of safeSnapshot.state) {
        if (!Array.isArray(entry) || !entry[1] || typeof entry[1] !== "object") continue;
        const itemId = subtaskIdOrNull(entry[0]);
        const origin = entry[1].origin;
        if (origin && typeof origin === "object") {
          if (itemId && origin.profileId && origin.sessionId && recallDispatchSession(id, origin.profileId) === origin.sessionId) {
            rememberSubtaskSession(id, itemId, origin.profileId, origin.sessionId);
          }
          delete origin.sessionId;
        }
      }
      conv.subtaskSnapshots ||= {};
      conv.subtaskSnapshots[squadId] = { snapshot: safeSnapshot, bootId: SUBTASK_SERVER_BOOT_ID };
      dirtyConversationIds.add(id);
      persistHistoryDeferred();
      return;
    }

    if (msg.type === "subtask_status") {
      const conversationId = historyIdOrNull(msg.conversationId);
      const subtaskId = subtaskIdOrNull(msg.subtaskId);
      const requestId = historyIdOrNull(msg.requestId);
      if (!conversationId || !subtaskId || !requestId) return;
      sendSubtaskStatus(conversationId, subtaskId, requestId);
      return;
    }

    if (msg.type === "subtask_stop") {
      const entry = SUBTASK_FOLLOWUPS.get(historyIdOrNull(msg.requestId));
      if (entry && entry.conversationId === historyIdOrNull(msg.conversationId)) {
        try { entry.controller.abort(); } catch { /* 已经停了就算了 */ }
      }
      return;
    }

    if (workerTicket && typeof msg.type === "string" && msg.type.startsWith("steering_")) {
      try {
        if (changeTicketSteering(workerTicket, msg)) return;
      } catch (error) {
        console.warn("[Orchestrator] Pending instruction update failed:", String(error));
      }
      deliver({ type: "steering_command_error", command: msg.type, userMessageId: getClientRequestId(msg) });
      return;
    }

    if (msg.type === "steering_update") {
      const steeringId = getClientRequestId(msg) || String(msg.steeringId ?? "").trim();
      const item = steeringItemForConversation(steeringId, msg.conversationId);
      const prompt = typeof msg.prompt === "string"
        ? msg.prompt.trim()
        : (typeof msg.text === "string" ? msg.text.trim() : null);
      const displayText = typeof msg.displayText === "string"
        ? msg.displayText.trim()
        : prompt;
      const composerText = typeof msg.composerText === "string"
        ? msg.composerText.trim()
        : displayText;
      if (!item || item.state !== "queued" || !prompt) {
        deliver({ type: "steering_command_error", command: msg.type, userMessageId: steeringId || null });
        return;
      }
      const updated = steeringQueue.update(steeringId, {
        displayText: displayText || prompt,
        msg: {
          ...item.msg,
          prompt,
          displayText: displayText || prompt,
          composerText: composerText || displayText || prompt,
        },
      }, item.ownerToken);
      if (!updated) {
        deliver({ type: "steering_command_error", command: msg.type, userMessageId: steeringId });
        return;
      }
      const fallbackIndex = session.queuedClientPrompts.findIndex(prompt => getClientRequestId(prompt) === steeringId);
      if (fallbackIndex >= 0) session.queuedClientPrompts[fallbackIndex] = updated.msg;
      deliver({ type: "steering_updated", ...steeringEventItem(updated) });
      return;
    }

    if (msg.type === "steering_remove") {
      const steeringId = getClientRequestId(msg) || String(msg.steeringId ?? "").trim();
      const item = steeringItemForConversation(steeringId, msg.conversationId);
      const removed = item ? steeringQueue.remove(steeringId, item.ownerToken) : null;
      if (!removed) {
        deliver({ type: "steering_command_error", command: msg.type, userMessageId: steeringId || null });
        return;
      }
      removeFallbackPrompt(removed);
      rememberClientRequest(steeringId, "stopped");
      deliver({
        type: "steering_removed",
        userMessageId: steeringId,
        conversationId: removed.conversationId,
        reason: "user_removed",
      });
      return;
    }

    if (msg.type === "steering_reorder") {
      const orderedIds = Array.isArray(msg.order)
        ? msg.order.map(id => String(id ?? "").trim()).filter(Boolean)
        : [];
      const firstItem = orderedIds.map(id => steeringItemForConversation(id, msg.conversationId)).find(Boolean);
      if (!firstItem || orderedIds.some(id => !steeringItemForConversation(id, msg.conversationId))
        || !steeringQueue.reorder(firstItem.ownerToken, orderedIds)) {
        deliver({ type: "steering_command_error", command: msg.type, userMessageId: null });
        return;
      }
      syncFallbackPromptOrder(firstItem.ownerToken);
      deliver({
        type: "steering_reordered",
        conversationId: firstItem.conversationId,
        order: steeringQueue.snapshot(firstItem.ownerToken).map(item => item.userMessageId),
      });
      return;
    }

    if (msg.type === "steering_resume") {
      const steeringId = getClientRequestId(msg) || String(msg.steeringId ?? "").trim();
      const item = steeringItemForConversation(steeringId, msg.conversationId);
      if (!item) {
        deliver({ type: "steering_command_error", command: msg.type, userMessageId: steeringId || null });
        return;
      }
      const resumed = steeringQueue.resumeOwner(item.ownerToken);
      const canStillSteer = session.activeForegroundDeliveryContext?.ownerToken === item.ownerToken
        && ((session.activeForegroundDeliveryContext.provider === "claude"
          && session.claudeTurnCompletionPending && !session.claudeStopRequested)
          || (session.activeForegroundDeliveryContext.provider === "codex" && CODEX_USE_PERSISTENT
            && session.abortCtrl && !session.abortCtrl.signal.aborted));
      for (const resumedItem of resumed) {
        let effectiveItem = resumedItem;
        if (!canStillSteer && resumedItem.delivery === "steer") {
          effectiveItem = steeringQueue.update(resumedItem.userMessageId, {
            delivery: "next_turn",
            reason: "resumed_after_stop",
          }, resumedItem.ownerToken) ?? resumedItem;
        }
        if (effectiveItem.delivery === "next_turn" && !session.queuedClientPrompts.includes(effectiveItem.msg)) {
          session.queuedClientPrompts.push(effectiveItem.msg);
        }
        deliver({ type: "steering_updated", ...steeringEventItem(effectiveItem) });
      }
      scheduleQueuedClientPromptDrain();
      return;
    }

    if (msg.reset) {
      if (workerTicket && !internalMessage) {
        void ticketAction(() => orchestrator.resetTicket(workerTicket.id, () => {
          dispatchInternalAgentMessage({ reset: true, conversationId: incomingId, preserveMessages: msg.preserveMessages });
        }), workerTicket.id, incomingId).then(result => {
          if (!result.ok) deliver({ type: "ticket_reset_rejected", conversationId: incomingId });
        });
        return;
      }
      session.activeForegroundDeliveryContext?.turnComplete?.({
        state: "stopped",
        output: "",
        error: null,
        dispatchedTickets: session.activeForegroundDeliveryContext?.dispatchedTickets || [],
      });
      session.activeForegroundDeliveryContext?.reportReceipt?.(false);
      for (const queued of session.queuedClientPrompts) {
        queued?.turnComplete?.({ state: "stopped", output: "", error: null, dispatchedTickets: [] });
      }
      session.claudeTurnEpoch += 1;
      clearPendingAskUserQuestion("session reset");
      finalizeActiveAssistantHistory("stopped");
      clearAllSteering("reset", historyIdOrNull(msg.conversationId) || session.activeHistoryConversationId);
      // 派发会话一并作废——重置后是新话题，再接着上一轮就成了串台。
      // 必须赶在 clearActiveHistoryConversation() 把 id 置空之前取。
      // 这里不能用 normalizeHistoryId：它拿不到合法值时会造一个新 id，
      // 而前端多数 reset 只发 {reset:true}，那样清掉的是个随机键，等于没清。
      const resetConversationId = historyIdOrNull(msg.conversationId) || session.activeHistoryConversationId;
      ACTIVE_DISPATCH_ABORTS.abortConversation(resetConversationId);
      abortSubtaskFollowups(resetConversationId);
      forgetDispatchSessions(resetConversationId);
      if (resetConversationId) {
        const conv = readHistory().find(entry => entry.id === resetConversationId);
        if (conv) {
          conv.sessionId = null;
          conv.sessionProvider = null;
          if (workerTicket || isStrategistConv) conv.contextResetIndex = conv.messages?.length || 0;
          persistHistoryDeferred();
        }
      }
      clearActiveHistoryConversation();
      clearSession();
      clearCodexThread();
      clearAgyConversation();
      session.lastInputTokens = 0;
      session.lastStrategistBoardFingerprint = null;
      session.lastStrategistMemoryFingerprint = null;
      /* 常驻进程绑定会话，重置后关闭旧进程。
         不 kill 也不会串台（下一轮各自的复用检查都会对不上），但那样会白留
         一个进程挂在后台等指令。 */
      killAgyRuntime();
      killCodexRuntime();
      if (session.abortCtrl) { session.abortCtrl.abort(); session.abortCtrl = null; }
      session.claudeRuntime.close();
      forgetClaudeRuntimeBinding();
      session.claudeTurnCompletionPending = false;
      session.claudeStopRequested = false;
      session.claudeRecoveryContext = null;
      session.claudePendingRecovery = null;
      session.claudeTaskWakeGraceUntil = 0;
      session.activeForegroundRequestId = null;
      session.activeForegroundConversationId = null;
      session.activeForegroundDeliveryContext = null;
      session.claudeAutoWakeOwner = null;
      clearTimeout(session.claudeAutoWakeOwnerTimer);
      session.claudeAutoWakeOwnerTimer = null;
      clearConversationEventState(resetConversationId);
      session.queuedClientPrompts.length = 0;
      clearTimeout(session.queuedClientPromptDrainTimer);
      session.queuedClientPromptDrainTimer = null;
      deliver({ type: "reset_complete", conversationId: resetConversationId, ...(msg.preserveMessages === true
        ? { preserveMessages: true }
        : {}) });
      return;
    }

    if (msg.setSession != null) {
      if (workerTicket) return;
      const restoredSessionId = String(msg.setSession);
      const restoredProvider = msg.sessionProvider === "codex" || msg.sessionProvider === "antigravity"
        ? msg.sessionProvider
        : "claude";
      /* 三家的会话 id 存在三个独立字段里。只写目标那个的话，另外两个还留着
         这个对话上次换厂商之前的旧 id，两条同时「有效」——下一轮走到哪个
         provider 分支，就接上哪条早就作废的会话。恢复一个就把另外两个清掉。
         带 if 是为了少写两次盘：这几个 clear 都会同步落 JSON 文件。 */
      // 跟手上这条是同一个 id，内存里记着的归属照旧；换了一条才去历史里认是谁的
      const restoredOwner = (family, currentId) => (currentId === restoredSessionId
        ? undefined
        : nativeSessionOwnerFromHistory(historyIdOrNull(msg.conversationId), family) ?? null);
      if (restoredProvider === "codex") {
        saveCodexThread(restoredSessionId, restoredOwner("codex", session.codexThreadId));
        if (session.sessionId) clearSession();
        if (session.agyConversationId) clearAgyConversation();
      } else if (restoredProvider === "antigravity") {
        saveAgyConversation(restoredSessionId, restoredOwner("antigravity", session.agyConversationId));
        if (session.sessionId) clearSession();
        if (session.codexThreadId) clearCodexThread();
      } else {
        saveSession(restoredSessionId, restoredOwner("claude", session.sessionId));
        if (session.codexThreadId) clearCodexThread();
        if (session.agyConversationId) clearAgyConversation();
      }
      if (msg.conversationId) {
        const nextConversationId = normalizeHistoryId(msg.conversationId);
        // A generation still streaming into a different conversation owns
        // activeHistoryConversationId until it finalizes — viewing another
        // conversation must not redirect its in-flight output.
        const generatingElsewhere = session.activeHistoryTurnOpen
          && session.activeHistoryTurnConversationId !== nextConversationId;
        if (!generatingElsewhere) {
          session.activeHistoryConversationId = nextConversationId;
          updateActiveConversationSession(restoredSessionId, restoredProvider);
        }
      }
      return;
    }

    if (msg.stop) {
      if (workerTicket) {
        if (!internalMessage) {
          void ticketAction(() => orchestrator.stopTicket(workerTicket.id), workerTicket.id, incomingId);
          return;
        }
        if (session.activeForegroundDeliveryContext?.workerAttempt !== msg.workerAttempt) return { pending: false };
        const { provider } = session.activeForegroundDeliveryContext;
        if (provider === "codex" || provider === "antigravity") {
          const controller = session.abortCtrl;
          controller?.abort();
          return { pending: Boolean(controller) };
        }
        session.claudeStopRequested = true;
        clearPendingAskUserQuestion("worker stopped");
        const runtime = session.claudeRuntime;
        const pump = runtime.pumpPromise;
        runtime.close();
        forgetClaudeRuntimeBinding();
        return Promise.resolve(pump).then(() => {
          finishClaudeTurn("stopped");
          return { pending: false };
        });
      }
      const requestedStopId = getClientRequestId(msg);
      if (requestedStopId) {
        const steeringItem = steeringItemForConversation(requestedStopId, msg.conversationId);
        const removedSteering = steeringItem
          ? steeringQueue.remove(requestedStopId, steeringItem.ownerToken)
          : null;
        if (removedSteering) {
          removeFallbackPrompt(removedSteering);
          rememberClientRequest(requestedStopId, "stopped");
          deliver({
            type: "steering_removed",
            userMessageId: requestedStopId,
            conversationId: removedSteering.conversationId,
            reason: "stopped",
          });
          deliver({ type: "stopped", userMessageId: requestedStopId });
          return;
        }
        const queuedIndex = session.queuedClientPrompts.findIndex(item => getClientRequestId(item) === requestedStopId);
        if (queuedIndex >= 0) {
          session.queuedClientPrompts.splice(queuedIndex, 1);
          rememberClientRequest(requestedStopId, "stopped");
          deliver({ type: "stopped", userMessageId: requestedStopId });
          scheduleQueuedClientPromptDrain();
          return;
        }
        if (session.activeForegroundRequestId !== requestedStopId) {
          const known = clientRequestStates.get(requestedStopId);
          if (known) acknowledgeClientRequest(requestedStopId, known.state);
          return;
        }
      }
      clearPendingAskUserQuestion("generation stopped");
      const claudeTurnWasPending = session.claudeTurnCompletionPending;
      const stoppedOwnerToken = session.activeForegroundDeliveryContext?.ownerToken ?? null;
      if (stoppedOwnerToken) {
        pauseSteeringOwner(stoppedOwnerToken);
      } else if (!requestedStopId) {
        for (const ownerToken of new Set(steeringQueue.snapshot()
          .filter(item => item.conversationId === session.conversationId)
          .map(item => item.ownerToken))) {
          pauseSteeringOwner(ownerToken);
        }
      }
      session.claudeTurnEpoch += 1;
      // 派出去的子进程一律先掐。放在分支之前：Claude 主模型那条路走的是
      // claudeRuntime.interrupt()，它只打断主模型，碰不到派发出去的活。
      const stoppedConversationId = historyIdOrNull(msg.conversationId)
        || session.activeForegroundConversationId
        || session.activeHistoryConversationId
        || session.conversationId;
      ACTIVE_DISPATCH_ABORTS.abortConversation(stoppedConversationId);
      if (session.abortCtrl) {
        const stoppedRequestId = session.activeForegroundRequestId;
        const activeAbort = session.abortCtrl;
        session.abortCtrl = null;
        activeAbort.abort();
        send({ type: "stopped" });
        completeClientRequest("stopped", stoppedRequestId);
        finalizeActiveAssistantHistory("stopped");
        scheduleQueuedClientPromptDrain();
      } else if (claudeTurnWasPending) {
        session.claudeStopRequested = true;
        if (session.claudeRuntime.foregroundRunning) {
          session.claudeRuntime.interrupt().catch((error) => {
            send({ type: "error", text: String(error) });
            finishClaudeTurn();
          });
        } else {
          finishClaudeTurn();
        }
      } else if (session.claudeRuntime.foregroundRunning) {
        session.claudeRuntime.interrupt().catch((error) => {
          send({ type: "error", text: String(error) });
          finishClaudeTurn();
        });
      } else {
        send({ type: "stopped", userMessageId: requestedStopId ?? null });
        completeClientRequest("stopped", requestedStopId);
      }
      return;
    }

    // The frontend normally queues follow-ups. Keep this server-side guard so a
    // stale or third-party client can never turn a new message into an implicit Stop.
    if (incomingId?.startsWith("wrk_") && !workerTicket) {
      const error = "工单不在当前 Vault 或已失效";
      deliver({ type: "error", text: error, userMessageId: getClientRequestId(msg) });
      return rejectDelivery(error);
    }
    if (workerTicket && !internalMessage) {
      const id = getClientRequestId(msg) || makeHistoryMessageId("user");
      const known = clientRequestStates.get(id);
      if (known?.conversationId === incomingId && known.state !== "rejected") {
        acknowledgeClientRequest(id, known.state);
        return;
      }
      void ticketAction(async () => {
        try {
          const preferred = workerTicket.execution.nextConfig || workerTicket.execution;
          const config = workerConfiguration({
            dispatchProvider: msg.dispatchProvider, profileId: msg.profileId || preferred.profileId,
            model: msg.model || preferred.model, effort: msg.effort ?? preferred.effort,
          });
          const images = msg.images ?? (msg.image ? [msg.image] : []);
          const result = await orchestrator.messageTicket(workerTicket.id, msg.prompt, {
            fromUser: true, requestId: id, config, steering: msg.deliveryMode === "steer",
            composerText: typeof msg.composerText === "string" ? msg.composerText.slice(0, 32_000) : null,
            displayText: typeof msg.displayText === "string" ? msg.displayText.slice(0, 32_000) : null,
            images: z.array(z.object({ mediaType: z.string().regex(/^image\/[a-z0-9.+-]+$/i),
              data: z.string().max(4_000_000) })).max(8).parse(images),
          });
          if (!result.ok) throw new Error(result.error);
          if (result.status === "queued" || result.delivery === "queued") {
            const queuedTicket = ticketStore.get(workerTicket.id);
            const entries = queuedTicket?.execution.pendingInstructions || [];
            const index = entries.findIndex(entry => entry.requestId === id);
            if (index >= 0 && entries[index].steering) {
              rememberClientRequest(id, "steering_queued");
              acknowledgeClientRequest(id, "steering_queued");
              deliver({ type: "steering_queued", ...ticketSteeringEvent(queuedTicket, entries[index], index) });
            } else if (index >= 0) {
              rememberClientRequest(id, "queued");
              acknowledgeClientRequest(id, "queued");
              deliver({ type: "request_queued", userMessageId: id, reason: "busy" });
            }
          }
          return result;
        } catch (error) {
          rememberClientRequest(id, "rejected");
          acknowledgeClientRequest(id, "rejected");
          if (msg.deliveryMode === "steer") deliver({ type: "steering_removed", userMessageId: id, reason: "rejected" });
          deliver({ type: "error", text: String(error?.message || error), userMessageId: id });
          return { ok: false, error: String(error?.message || error) };
        }
      }, workerTicket.id, incomingId);
      return;
    }
    if (workerTicket && !orchestrator.ownsAttempt(workerTicket.id, msg.workerAttempt)) {
      return rejectDelivery("工单轮次已失效");
    }
    if (!internalMessage) delete msg.ticketId;

    let requestId = getClientRequestId(msg);
    if (deletedHistoryConversationIds.has(historyIdOrNull(msg.conversationId))) {
      deliver({ type: "error", text: "对话已删除，请新建对话后发送。", userMessageId: requestId });
      return rejectDelivery("对话已删除");
    }
    if (!requestId && msg.deliveryMode === "steer") {
      requestId = normalizeHistoryId(makeHistoryMessageId("user"));
      msg.userMessageId = requestId;
    }
    const knownRequest = requestId ? clientRequestStates.get(requestId) : null;
    if (!internalMessage && !fromQueue && knownRequest && knownRequest.conversationId === incomingId) {
      acknowledgeClientRequest(requestId, knownRequest.state);
      if (knownRequest.state === "queued") {
        const position = session.queuedClientPrompts.findIndex(item => getClientRequestId(item) === requestId) + 1;
        deliver({ type: "request_queued", reason: "busy", position: position || null, userMessageId: requestId });
      } else if (knownRequest.state === "steering_queued") {
        const item = steeringQueue.get(requestId);
        if (item) deliverSteeringQueued(item);
      } else if (knownRequest.state === "running") {
        deliver({ type: "request_started", userMessageId: requestId });
      }
      return { state: knownRequest.state };
    }

    const activeRestartLease = getActiveRestartLease();
    if (activeRestartLease) {
      deliver({
        type: "request_retry",
        reason: "sidecar_restarting",
        userMessageId: requestId,
        retryAfterMs: Math.max(100, activeRestartLease.expiresAt - Date.now() + 50),
      });
      return rejectDelivery("服务正在重启，请稍后再试");
    }

    const incomingProfileData = readProfiles();
    if (msg.profileId && incomingProfileData.profiles.some(p => p.id === msg.profileId)) {
      incomingProfileData.activeProfileId = msg.profileId;
    }
    const incomingDispatchProfile = msg.dispatchProvider
      ? resolveDispatchProfile(incomingProfileData, msg.dispatchProvider)
      : null;
    const incomingActiveProfile = getActiveProfile(incomingProfileData);
    const incomingProvider = incomingDispatchProfile?.provider
      ?? incomingActiveProfile?.provider
      ?? "claude";
    const incomingProfileId = incomingDispatchProfile?.id ?? incomingActiveProfile?.id ?? null;
    const schedulerScope = schedulerScopeForTurn({
      internalMessage,
      sourceChannel: msg.sourceChannel,
      sourcePeer: msg.sourcePeer,
      workerTicket,
      dispatchProvider: msg.dispatchProvider,
      webPeer: WEB_SCHEDULER_PEER,
    });
    const incomingRuntimeKey = clientRuntimeKey(
      msg,
      incomingProvider,
      incomingDispatchProfile ?? incomingActiveProfile,
      schedulerScope,
    );
    const crossesActiveClaudeTasks = (incomingProvider === "codex" || incomingProvider === "antigravity")
      && session.claudeRuntime.taskIds.size > 0;
    const clientPromptBusy = shouldQueueClientPrompt() || crossesActiveClaudeTasks;
    if (clientPromptBusy && (workerTicket || msg.reportReceipt)) return rejectDelivery("目标会话正忙");
    if (!fromQueue && msg.deliveryMode === "steer" && clientPromptBusy) {
      const steeringConversationId = msg.conversationId
        ? normalizeHistoryId(msg.conversationId)
        : (session.activeForegroundConversationId || session.claudeRuntimeConversationId || normalizeHistoryId(null));
      msg.conversationId = steeringConversationId;
      const context = session.activeForegroundDeliveryContext;
      const canSteerCurrentClaudeTurn = Boolean(
        context
        && context.provider === "claude"
        && incomingProvider === "claude"
        && !msg.dispatchProvider
        && context.conversationId === steeringConversationId
        && context.profileId === incomingProfileId
        && context.runtimeKey === incomingRuntimeKey
        && session.claudeTurnCompletionPending
        && !session.claudeStopRequested
      );
      const canSteerCurrentCodexTurn = Boolean(CODEX_USE_PERSISTENT && context
        && context.provider === "codex" && incomingProvider === "codex" && !msg.dispatchProvider
        && context.conversationId === steeringConversationId && context.profileId === incomingProfileId
        && context.runtimeKey === incomingRuntimeKey && session.abortCtrl && !session.abortCtrl.signal.aborted);
      const canSteer = canSteerCurrentClaudeTurn || canSteerCurrentCodexTurn;
      const ownerToken = context?.ownerToken
        ?? `fallback:${session.activeForegroundRequestId ?? "background"}:${session.claudeTurnEpoch}:${steeringConversationId}`;
      const displayText = typeof msg.displayText === "string" && msg.displayText.trim()
        ? msg.displayText.trim()
        : String(msg.prompt || "").trim();
      const reason = canSteer
        ? null
        : (crossesActiveClaudeTasks ? "provider_switch_wait" : "steering_not_supported");
      const { item, inserted } = steeringQueue.enqueue({
        userMessageId: requestId,
        ownerToken,
        conversationId: steeringConversationId,
        displayText,
        delivery: canSteer ? "steer" : "next_turn",
        reason,
        provider: incomingProvider,
        profileId: incomingProfileId,
        msg,
      });
      if (inserted && item.delivery === "next_turn") session.queuedClientPrompts.push(msg);
      rememberClientRequest(requestId, "steering_queued");
      acknowledgeClientRequest(requestId, "steering_queued");
      deliverSteeringQueued(item);
      return { state: "queued" };
    }
    if (clientPromptBusy) {
      const fallbackSteeringItem = fromQueue ? steeringQueue.get(requestId) : null;
      if (fallbackSteeringItem?.delivery === "next_turn") {
        session.queuedClientPrompts.unshift(msg);
        rememberClientRequest(requestId, "steering_queued");
        acknowledgeClientRequest(requestId, "steering_queued");
        deliverSteeringQueued(fallbackSteeringItem);
        return { state: "queued" };
      }
      if (fromQueue) session.queuedClientPrompts.unshift(msg);
      else session.queuedClientPrompts.push(msg);
      rememberClientRequest(requestId, "queued");
      acknowledgeClientRequest(requestId, "queued");
      const position = session.queuedClientPrompts.findIndex(item => item === msg) + 1;
      deliver({
        type: "request_queued",
        reason: crossesActiveClaudeTasks ? "provider_switch_wait" : "busy",
        position: position || session.queuedClientPrompts.length,
        userMessageId: requestId,
      });
      return { state: "queued" };
    }
    const requestConversationId = normalizeHistoryId(msg.conversationId);
    msg.conversationId = requestConversationId;

    /* 并发上限。每个在跑的对话是一个真实的 SDK 子进程加一份 token 消耗，
       不设限不是「不限制」，是把撞墙的时机交给运气。
       已经在跑的那个对话再发一条不占新名额——那是它自己的下一轮。 */
    if (!sessions.canRun(requestConversationId)) {
      rememberClientRequest(requestId, "rejected");
      acknowledgeClientRequest(requestId, "rejected");
      send({
        type: "error",
        text: `同时进行的对话已达上限（${MAX_CONCURRENT_CONVERSATIONS} 个）。`
          + `等其中一个跑完，或先停掉一个再发。`,
      });
      return rejectDelivery("并发对话已达上限");
    }

    if (fromQueue) {
      const fallbackItem = steeringQueue.get(requestId);
      if (fallbackItem?.delivery === "next_turn") {
        const claim = steeringQueue.claimNext(
          fallbackItem.ownerToken,
          item => item.userMessageId === requestId && item.delivery === "next_turn",
        );
        if (claim) {
          const removed = steeringQueue.commitClaim(requestId, claim.claimToken);
          if (removed) {
            deliver({
              type: "steering_removed",
              userMessageId: requestId,
              conversationId: removed.conversationId,
              reason: "fallback_started",
            });
          }
        }
      }
    }
    const startMeta = internalMessage ? {
      displayText: typeof msg.displayText === "string" && msg.displayText.trim()
        ? msg.displayText.trim()
        : String(msg.prompt || "").trim(),
      sourceChannel: msg.sourceChannel || null,
    } : null;
    startClientRequest(requestId, requestConversationId, startMeta);
    // 这一轮经由哪条路：历史里的消息照它打标记，换模型时靠它算出谁错过了哪几轮
    const turnRoute = historyRoute({
      provider: incomingProvider,
      profileId: incomingProfileId,
      dispatch: Boolean(msg.dispatchProvider),
      model: msg.dispatchProvider
        ? (incomingDispatchProfile ? dispatchModelForProfile(incomingDispatchProfile) : null)
        : (msg.model || null),
    });
    session.activeForegroundDeliveryContext = {
      requestId,
      ownerToken: `foreground:${requestId ?? crypto.randomUUID()}:${crypto.randomUUID()}`,
      conversationId: requestConversationId,
      provider: incomingProvider,
      profileId: incomingProfileId,
      runtimeKey: incomingRuntimeKey,
      workerAttempt: msg.workerAttempt,
      reportReceipt: msg.reportReceipt,
      reportFallbackText: msg.reportFallbackText,
      turnComplete: msg.turnComplete,
      sourceChannel: msg.sourceChannel || null,
      sourcePeer: msg.sourcePeer || null,
      dispatchedTickets: [],
      route: turnRoute,
    };
    finalizeActiveAssistantHistory("complete");
    /* 本轮之前的记录先拍下来：beginServerConversationFromClient 马上要把这条用户消息
       追加进去，派发那条路又要到更后面才用得上。 */
    const priorConversation = readHistory().find(conv => conv.id === requestConversationId);
    const priorMessages = (priorConversation?.messages || []).slice(
      workerTicket || isStrategistConv ? priorConversation?.contextResetIndex || 0 : 0
    );
    releaseForeignNativeSession(turnRoute);
    const nativeSession = incomingProvider === "codex" ? session.codexThreadId
      : incomingProvider === "antigravity" ? session.agyConversationId
      : session.sessionId || session.claudeRuntime.started;
    const contextOptions = { route: turnRoute, userMessageId: msg.userMessageId };
    const providerPrompt = msg.dispatchProvider ? msg.prompt : withConversationContext(
      msg.prompt,
      priorMessages,
      { ...contextOptions, resume: Boolean(nativeSession) },
    );
    /* 以为能续接、实际对方另起了一条新会话时用这份（codex 的 thread 被删、版本不认）：
       新会话什么都不记得，得整段补。用到才算——绝大多数轮次续接都是成的。 */
    const freshProviderPrompt = () => (msg.dispatchProvider ? msg.prompt : withConversationContext(
      msg.prompt,
      priorMessages,
      { ...contextOptions, resume: false },
    ));
    try {
      beginServerConversationFromClient(msg);
    } catch (error) {
      if (!workerTicket && !msg.reportReceipt) throw error;
      session.activeForegroundDeliveryContext.historyError = String(error?.message || error);
      send({ type: "error", text: String(error?.message || error) });
      send({ type: "done" });
      completeClientRequest("error", requestId);
      return rejectDelivery(String(error?.message || error));
    }

    const isWechatTurn = msg.sourceChannel === "wechat";
    const localSchedulerScope = incomingProvider === "codex" || incomingProvider === "antigravity" ? null : schedulerScope;

    // Build message content — text only, or images + text
    const images = msg.images ?? (msg.image ? [msg.image] : []);
    const userMsg = buildClaudeUserMessage({ ...msg, prompt: providerPrompt });
    const content = userMsg.message.content;

    const ac = new AbortController();
    const permissionMode = PERMISSION_MODES.has(msg.permissionMode)
      ? msg.permissionMode
      : DEFAULT_PERMISSION_MODE;
    const profileData = readProfiles();
    // activeProfileId 由客户端 localStorage 管理，随每条消息传入；服务端直接使用，无需持久化
    if (msg.profileId && profileData.profiles.some(p => p.id === msg.profileId)) {
      profileData.activeProfileId = msg.profileId;
    }
    const activeProfile = getActiveProfile(profileData);
    const effort = reasoningEffort(msg.effort, activeProfile?.provider);

    if (!msg.dispatchProvider && activeProfile && !isSubscriptionProvider(activeProfile.provider) && !activeProfile.apiKey) {
      send({ type: "error", text: `${activeProfile.name} 的 API Key 还没有配置，请先在账号设置里保存。` });
      send({ type: "done" });
      completeClientRequest("error", requestId);
      session.abortCtrl = null;
      scheduleQueuedClientPromptDrain();
      return rejectDelivery("运行器启动前检查失败");
    }
    if (!msg.dispatchProvider && activeProfile?.provider === "codex" && !isCodexAuthAvailable()) {
      send({ type: "error", text: "Codex 还没有登录，请先打开 Codex 客户端或运行 codex login 完成 ChatGPT 账号登录。" });
      send({ type: "done" });
      completeClientRequest("error", requestId);
      session.abortCtrl = null;
      scheduleQueuedClientPromptDrain();
      return rejectDelivery("运行器启动前检查失败");
    }
    if (!msg.dispatchProvider && activeProfile?.provider === "antigravity" && !isAgyAuthAvailable()) {
      send({ type: "error", text: "Antigravity CLI 还没准备好，请先安装 agy 并运行一次 agy 完成 Google 账号登录。" });
      send({ type: "done" });
      completeClientRequest("error", requestId);
      session.abortCtrl = null;
      scheduleQueuedClientPromptDrain();
      return rejectDelivery("运行器启动前检查失败");
    }
    const resolvedCwd = workerTicket ? workerTicket.execution.cwd : resolveAllowedCwd(msg.cwd);
    const conversationRole = workerTicket ? "worker" : (isStrategistConv ? "strategist" : "normal");
    const effectivePermissionMode = isStrategistConv
      ? "plan"
      : workerTicket
        ? (ALLOW_MACHINE_ACCESS && workerTicket.mandate?.allowBash ? "bypassPermissions" : "auto")
        : permissionMode;
    const strategistContextBlock = isStrategistConv
      ? orchestrator.buildStrategistContextBlock(requestConversationId, resolvedCwd)
      : "";
    const workerSpecialistDoc = workerTicket?.specialistId
      ? loadSpecialists(DEFAULT_CWD).find(s => s.id === workerTicket.specialistId) || null
      : null;
    const workerSystemAddon = workerTicket
      ? (msg.workerSystemPrompt || buildWorkerSystemPrompt(workerTicket, workerSpecialistDoc))
      : "";

    if (isStrategistConv && msg.dispatchProvider) {
      const toolId = `ticket_dispatch_${requestId || crypto.randomUUID()}`;
      const input = {
        title: String(msg.displayText || msg.prompt || "").trim().slice(0, 120),
        goal: msg.prompt, provider: msg.dispatchProvider, writeScope: ["*"],
      };
      send({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "dispatch_task", input }] } });
      void dispatchConfiguredTicket(input, { cwd: resolvedCwd, profiles: profileData }).catch(error => ({
        ok: false, error: String(error?.message || error),
      })).then(result => {
        if (session.activeForegroundDeliveryContext?.requestId !== requestId) return;
        send({ type: "user", message: { role: "user", content: [{
          type: "tool_result", tool_use_id: toolId, is_error: !result.ok,
          content: [{ type: "text", text: JSON.stringify(result) }],
        }] } });
        send({ type: "done" });
        completeClientRequest(result.ok ? "complete" : "error", requestId);
      }).catch(error => {
        completeClientRequest("error", requestId);
        console.warn("[Orchestrator] Dispatch receipt failed:", error);
      });
      return { state: "started" };
    }

    // 用户通过 >厂商 明确指定时，不再让主模型二次判断；直接调用同一派发执行器，
    // 同时合成标准的 tool_use/tool_result 事件，复用现有编队卡与历史链路。
    if (msg.dispatchProvider) {
      const dispatchTurnEpoch = ++session.claudeTurnEpoch;
      const dispatchToolUseId = `dispatch_${crypto.randomUUID()}`;
      const dispatchReason = typeof msg.dispatchReason === "string" && msg.dispatchReason.trim()
        ? msg.dispatchReason.trim()
        : "用户通过 > 明确指定厂商";
      // 派发只送文字。前面那段按 msg.images 拼出来的多模态 content 走不到这条
      // 路径——与其把用户附的图静默丢掉让他以为对方看过了，不如直接说清楚。
      if (images.length > 0) {
        send({ type: "error", text: "派发给其他厂商时暂不支持图片，请去掉图片后重发，或者把这轮交给当前模型。" });
        send({ type: "done" });
        completeClientRequest("error", requestId);
        session.abortCtrl = null;
        scheduleQueuedClientPromptDrain();
        return;
      }
      // 同一条对话里再派给同一个厂商，就接着上一轮说
      const dispatchConvId = historyIdOrNull(msg.conversationId) || session.activeHistoryConversationId;
      const dispatchProfile = resolveDispatchProfile(profileData, msg.dispatchProvider);
      const dispatchProfileId = dispatchProfile?.id || null;
      // 同一家正在派发中就不续接：两个进程同时往一条 thread 里写，
      // 对方那边的历史会交错成谁也读不懂的样子
      const canResume = Boolean(dispatchConvId && dispatchProfileId)
        && !isDispatchInflight(dispatchConvId, dispatchProfileId);
      const resumeSessionId = canResume
        ? recallDispatchSession(dispatchConvId, dispatchProfileId)
        : null;
      const releaseDispatchInflight = markDispatchInflight(dispatchConvId, dispatchProfileId);
      const dispatchGeneration = dispatchGenerationOf(dispatchConvId);
      ACTIVE_DISPATCH_ABORTS.add(ac, dispatchConvId);
      const dispatchInput = {
        provider: msg.dispatchProvider,
        task: msg.prompt,
        reason: dispatchReason,
        ...(resumeSessionId ? { resumed: true } : {}),
      };
      /* 「>codex 接着完成」「这18张图换个技能重画」——派发的话几乎都在指代前文，
         而对方只拿到这一句。第一次派给它时整段补上对话记录；接着上次的派发会话
         说时，只补它上次之后这个对话里又发生的事。卡片上显示的仍是用户的原话。 */
      const dispatchTask = withConversationContext(msg.prompt, priorMessages, {
        ...contextOptions,
        resume: Boolean(resumeSessionId),
      });
      const dispatchSteps = [];
      const DISPATCH_STEPS_MAX = 200;
      session.abortCtrl = ac;
      const isCurrentDispatchTurn = () => (
        dispatchTurnEpoch === session.claudeTurnEpoch
        && session.abortCtrl === ac
        && session.activeForegroundRequestId === requestId
      );
      send({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{
            type: "tool_use",
            id: dispatchToolUseId,
            name: "dispatch_to_provider",
            input: dispatchInput,
          }],
        },
      });
      (async () => {
        try {
          const dispatchResult = await executeProviderDispatch({
            provider: msg.dispatchProvider,
            task: dispatchTask,
            cwd: resolvedCwd,
            permissionMode,
            profileData,
            abortController: ac,
            resumeSessionId,
            // 拿到 id 立刻记，不等本轮成功。用户中断时对方已经建立了上下文，
            // 这个 id 仍然有效——等 await 返回才记的话，中断抛异常就全丢了。
            // 但对话已被重置过就别写回去，否则「新对话」会接上旧话题
            onSession: (id) => {
              if (dispatchGenerationOf(dispatchConvId) !== dispatchGeneration) return;
              rememberDispatchSession(dispatchConvId, dispatchProfileId, id);
              // 子任务页里接着追问时续接的就是这一条
              rememberSubtaskSession(dispatchConvId, dispatchToolUseId, dispatchProfileId, id);
            },
            // 这条路径手里就有 tool_use_id，前端直接按 id 归位，不必再算 key
            onStep: (name, input) => {
              if (!isCurrentDispatchTurn()) return;
              if (dispatchSteps.length < DISPATCH_STEPS_MAX) {
                dispatchSteps.push({ name: String(name || "tool"), input: compactToolInput(input) });
              }
              try {
                send({ type: "dispatch_step", toolUseId: dispatchToolUseId, name, input });
              } catch { /* 连接已断则忽略 */ }
            },
          });
          if (!isCurrentDispatchTurn()) return;
          noteDispatchStepsInHistory(dispatchSteps);
          const resultText = JSON.stringify({ ok: true, reason: dispatchReason, ...dispatchResult });
          send({
            type: "user",
            message: {
              role: "user",
              content: [{
                type: "tool_result",
                tool_use_id: dispatchToolUseId,
                content: [{ type: "text", text: resultText }],
              }],
            },
          });
          send({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "text", text: dispatchResult.output }],
            },
            dispatch: {
              provider: dispatchResult.provider,
              providerName: dispatchResult.providerName,
              model: dispatchResult.model,
            },
          });
          send({
            type: "result",
            subtype: "success",
            provider: dispatchResult.provider,
            model: dispatchResult.model,
            dispatched: true,
          });
          send({ type: "done" });
          completeClientRequest("complete", requestId);
        } catch (error) {
          // 只在「对方压根没认这条会话」时丢弃：那个 id 已经失效，留着的话之后
          // 每次都会拿同一个坏 id 去试，一直失败到重启为止。
          //
          // 中断必须排除：用户按停止时厂商往往还没发出 thread.started / init，
          // sessionEstablished 仍是 false，但那条 thread 其实好好的——照着
          // established 判就会把好会话删掉。
          // 传 resumeSessionId 做比对：并发分支可能已经往同一个 key 写了新会话，
          // 无条件删会连别人的一起删掉。
          if (resumeSessionId
            && error?.name !== "AbortError"
            && error?.dispatchSessionEstablished === false
            && dispatchGenerationOf(dispatchConvId) === dispatchGeneration) {
            dropDispatchSession(dispatchConvId, dispatchProfileId, resumeSessionId);
          }
          if (!isCurrentDispatchTurn()) return;
          // 停下或出错之前做过的改动同样算数，下一轮接手的模型得知道
          noteDispatchStepsInHistory(dispatchSteps);
          if (error?.name === "AbortError") {
            send({ type: "stopped" });
            completeClientRequest("stopped", requestId);
          } else {
            const errorText = String(error?.message || error);
            send({
              type: "user",
              message: {
                role: "user",
                content: [{
                  type: "tool_result",
                  tool_use_id: dispatchToolUseId,
                  is_error: true,
                  content: [{ type: "text", text: errorText }],
                }],
              },
            });
            send({ type: "error", text: errorText });
            send({ type: "done" });
            completeClientRequest("error", requestId);
          }
        } finally {
          ACTIVE_DISPATCH_ABORTS.delete(ac);
          releaseDispatchInflight();
          if (session.abortCtrl === ac) session.abortCtrl = null;
          deliverSessionsSnapshot();
          scheduleQueuedClientPromptDrain();
        }
      })();
      return;
    }

    const webEnv = buildAgentEnv(profileData, effort, msg.model);
    webEnv.PWD = resolvedCwd; // 让 agent 报告的工作目录与实际 cwd 一致
    const systemAppendParts = [];
    const disallowedToolsSet = new Set();
    const mcpServers = {};
    if (isStrategistConv) {
      mcpServers.orchestrator = _buildOrchestratorMcpServer({
        parentConversationId: requestConversationId,
        cwd: resolvedCwd,
        permissionMode,
        profileData,
      });
      systemAppendParts.push(STRATEGIST_SYSTEM_PROMPT);
      if (isWechatTurn) systemAppendParts.push(WECHAT_FELLOW_PROMPT);
      if (strategistContextBlock) systemAppendParts.push(strategistContextBlock);
      for (const toolName of STRATEGIST_DISALLOWED_TOOLS) disallowedToolsSet.add(toolName);
    } else if (workerTicket) {
      if (workerSystemAddon) systemAppendParts.push(workerSystemAddon);
    } else if (DISPATCH_AUTO_ENABLED) {
      mcpServers.dispatch = _buildDispatchMcpServer({
        cwd: resolvedCwd,
        permissionMode,
        profileData,
        conversationId: historyIdOrNull(msg.conversationId) || session.activeHistoryConversationId,
        // 用户按停止时，派出去的子进程也要跟着停
        getAbortSignal: () => ac.signal,
        sendStep: (payload) => { try { send({ type: "dispatch_step", ...payload }); } catch { /* 连接已断则忽略 */ } },
      });
    }
    if (localSchedulerScope) {
      mcpServers.scheduler = _buildSchedulerMcpServer(localSchedulerScope);
      systemAppendParts.push(INKFELLOW_SCHEDULER_PROMPT);
    }
    const options = {
      cwd: resolvedCwd,
      permissionMode: isStrategistConv ? "auto" : effectivePermissionMode,
      allowDangerouslySkipPermissions: effectivePermissionMode === "bypassPermissions",
      ...(isStrategistConv ? {
        tools: READ_ONLY_TOOLS,
        strictMcpConfig: true,
        settingSources: [],
      } : workerTicket ? {
        tools: workerAllowedTools(workerTicket),
        ...(workerTicket.mandate?.allowExternalAction === true ? {} : { strictMcpConfig: true, settingSources: [] }),
      } : {}),
      ...(workerTicket ? { maxTurns: workerTicket.mandate.maxTurns } : {}),
      abortController: ac,
      includePartialMessages: true,
      effort,
      env: webEnv,
      mcpServers,
      ...(systemAppendParts.length > 0
        ? { systemPrompt: { type: "preset", preset: "claude_code", append: systemAppendParts.join("\n\n") } }
        : {}),
      ...(disallowedToolsSet.size > 0 ? { disallowedTools: [...disallowedToolsSet] } : {}),
    };
    if (session.sessionId) options.resume = session.sessionId;
    if (!activeProfile || activeProfile.provider === "claude") {
      if (msg.model) options.model = msg.model;
    }

    // Fellow 主对话或 Worker 走 Codex / Antigravity 时没有 Claude SDK 的 systemPrompt.append：
    // 仅在首次起会话时注入完整角色设定与记忆；续接原生会话时只附任务盘面变化增量，避免每轮重复灌几千字提示词。
    const nonClaudeStrategistNote = "\n（你已通过 orchestrator MCP 工具集挂载原生工单与定时工具：dispatch_task、list_tickets、inspect_ticket、recall_ticket_detail、message_ticket、stop_ticket、list_providers、create_schedule、get_schedule_time、list_schedules、delete_schedule、toggle_schedule。需要派发多个任务时，请直接并行多次调用 dispatch_task，不要让用户手动复制指令。）";
    const wechatRoleAddon = isWechatTurn ? `\n\n${WECHAT_FELLOW_PROMPT}` : "";
    const strategistBoardBlock = isStrategistConv
      ? orchestrator.buildStrategistTicketBoardBlock(requestConversationId)
      : "";
    const strategistMemoryBlock = isStrategistConv
      ? readStrategistMemory(resolvedCwd)
      : "";
    const nonClaudeStrategistPrefix = isStrategistConv
      ? buildNonClaudeStrategistPrefix({
          nativeSession: Boolean(nativeSession),
          systemPrompt: STRATEGIST_SYSTEM_PROMPT,
          note: nonClaudeStrategistNote,
          wechatAddon: wechatRoleAddon,
          isWechatTurn,
          contextBlock: strategistContextBlock,
          ticketBoardBlock: strategistBoardBlock,
          lastBoardFingerprint: session.lastStrategistBoardFingerprint,
          memoryBlock: strategistMemoryBlock,
          lastMemoryFingerprint: session.lastStrategistMemoryFingerprint ?? null,
        })
      : null;
    if (isStrategistConv && nonClaudeStrategistPrefix) {
      session.lastStrategistBoardFingerprint = nonClaudeStrategistPrefix.boardFingerprint;
      session.lastStrategistMemoryFingerprint = nonClaudeStrategistPrefix.memoryFingerprint;
    }
    const rolePromptPrefix = isStrategistConv
      ? (nonClaudeStrategistPrefix?.prefix || "")
      : (workerTicket && !nativeSession && workerSystemAddon ? `${workerSystemAddon}\n\n---\n` : "");
    const nonClaudePrompt = rolePromptPrefix + providerPrompt;
    const nonClaudeFreshPrompt = () => {
      const prefix = workerSystemAddon
        ? `${workerSystemAddon}\n\n---\n`
        : (isStrategistConv
          ? buildNonClaudeStrategistPrefix({
              nativeSession: false,
              systemPrompt: STRATEGIST_SYSTEM_PROMPT,
              note: nonClaudeStrategistNote,
              wechatAddon: wechatRoleAddon,
              isWechatTurn,
              contextBlock: strategistContextBlock,
              ticketBoardBlock: strategistBoardBlock,
            }).prefix
          : rolePromptPrefix);
      return prefix + freshProviderPrompt();
    };

    // ── Antigravity CLI（agy）路径 ─────────────────────────────
    if (activeProfile?.provider === "antigravity") {
      // 和 Codex 那条一样：三家共用一套 UI/历史/停止状态，Claude 那边空了就先关掉，
      // 免得它的自动续跑再开一条流出来
      if (session.claudeRuntime.started) {
        session.claudeRuntime.close();
        forgetClaudeRuntimeBinding();
      }
      const agyTurnEpoch = ++session.claudeTurnEpoch;
      session.abortCtrl = ac;
      const isCurrentAgyTurn = () => (
        agyTurnEpoch === session.claudeTurnEpoch
        && session.abortCtrl === ac
        && session.activeForegroundRequestId === requestId
      );
      (async () => {
        try {
          const translate = agyProvider.createTranslator();
          const model = resolveAgyModel(msg.model, activeProfile);
          send({ type: "system", subtype: "status", status: "requesting" });
          /* 走常驻进程：起一次 agy 要十几秒，一个对话只该付一次。接哪条会话由
             它自己从 session.agyConversationId 取——这轮结束前那个值还可能被
             下面的 onSession 改写，在这里先取会取到旧的。 */
          const run = await runAgyPersistent({
            prompt: nonClaudePrompt,
            images: msg.images ?? (msg.image ? [msg.image] : []),
            cwd: resolvedCwd,
            model,
            effort,
            permissionMode: effectivePermissionMode,
            extraAddDirs: isStrategistConv ? [ensureAgyStrategistPluginDir(resolvedCwd)] : [],
            signal: ac.signal,
            // id 在 init 事件里就有，先记下来——中断时这条会话仍然有效
            onSession: (id) => {
              saveAgyConversation(id, activeProfile?.id ?? null);
              if (isCurrentAgyTurn()) send({ type: "session", sessionId: id, provider: "antigravity" });
            },
            onEvent: (ev) => {
              if (!isCurrentAgyTurn()) return;
              for (const out of translate(ev)) send(out);
            },
          });
          if (!isCurrentAgyTurn()) return;
          if (run.finishedReason === "interrupted") throw makeAbortError("Antigravity 请求已取消");
          if (run.status !== "SUCCESS" || run.finishedReason) {
            const diagnostic = typeof run.error === "string" ? run.error.trim() : "";
            const raw = diagnostic || run.text || `Antigravity 请求失败（${run.finishedReason || run.status || "未返回结束状态"}）`;
            console.error(`[agy] ${run.status}: ${raw.slice(0, 300)}`);
            const response = run.response === diagnostic ? "" : run.response;
            const connectionTimeout = /\b(?:tls handshake timeout|timeout awaiting response headers|stream idle timeout)\b/i.test(diagnostic);
            const connectionReset = /\b(?:connection reset by peer|existing connection was forcibly closed by the remote host)\b/i.test(diagnostic);
            const isGeminiConnectionFailure = /^gemini(?:-|$)/i.test(model)
              && (!run.finishedReason || run.finishedReason === "error")
              && (connectionTimeout || connectionReset);
            if (!isGeminiConnectionFailure) throw new Error(explainAgyFailure(raw));

            const connectionIssue = connectionTimeout ? "连接超时" : "连接中断";
            const partialOutput = translate.finishPartial(response);
            if (partialOutput === null) {
              const retryable = !translate.hasToolActivity();
              if (retryable) {
                rememberAgyRetryDraft(msg, requestId, {
                  conversationId: requestConversationId, model, effort, permissionMode, profileId: activeProfile.id,
                });
              }
              send({
                type: "error", provider: "antigravity", retryable, details: diagnostic,
                text: retryable
                  ? `Gemini ${connectionIssue}，本轮没有可用结果。`
                  : `Gemini ${connectionIssue}，工具执行结果未确认。请先检查已有改动。`,
              });
              send({ type: "done" });
              completeClientRequest(!retryable && workerTicket ? "partial" : "error", requestId);
              return;
            }

            for (const out of partialOutput) send(out);
            send({
              type: "result", subtype: "partial", status: "partial", provider: "antigravity",
              text: `已保留本轮输出。${connectionIssue}，完成状态待确认。`,
              details: diagnostic,
              usage: run.usage ?? null,
            });
            send({ type: "done", status: "partial" });
            completeClientRequest("partial", requestId);
            return;
          }
          send({ type: "result", subtype: "success", usage: run.usage ?? null, provider: "antigravity" });
          send({ type: "done" });
          completeClientRequest("complete", requestId);
        } catch (err) {
          if (!isCurrentAgyTurn()) return;
          if (err?.name === "AbortError") {
            send({ type: "stopped" });
            completeClientRequest("stopped", requestId);
          } else {
            send({ type: "error", text: String(err?.message || err) });
            send({ type: "done" });
            completeClientRequest("error", requestId);
          }
        } finally {
          if (session.abortCtrl === ac) session.abortCtrl = null;
          scheduleQueuedClientPromptDrain();
        }
      })();
      return { state: "started" };
    }

    // ── Codex SDK 路径 ────────────────────────────────────────
    if (activeProfile?.provider === "codex") {
      // The two providers share one UI/history/Stop state. Once Claude has no
      // foreground or background work left, close its idle process before Codex
      // starts so a late auto-continuation cannot create a second stream.
      if (session.claudeRuntime.started) {
        session.claudeRuntime.close();
        forgetClaudeRuntimeBinding();
      }
      const codexTurnEpoch = ++session.claudeTurnEpoch;
      session.abortCtrl = ac;
      const codexDeliveryContext = session.activeForegroundDeliveryContext;
      const codexTempImagePaths = [];
      const isCurrentCodexTurn = () => (
        codexTurnEpoch === session.claudeTurnEpoch
        && session.abortCtrl === ac
        && session.activeForegroundRequestId === requestId
      );
      const codexImages = msg.images ?? (msg.image ? [msg.image] : []);
      const codexModel = msg.model || activeProfile.sonnetModel || codexDefaultModels().sonnetModel;
      (async () => {
        try {
          /* 常驻 app-server：进程和 WebSocket 都跨轮复用，第二轮起省掉约 10 秒
             的进程起停，也不必每轮重新赌一次建连空窗。 */
          if (CODEX_USE_PERSISTENT) {
            const run = await runCodexPersistent({
              prompt: nonClaudePrompt,
              freshPrompt: nonClaudeFreshPrompt,
              images: codexImages,
              cwd: resolvedCwd,
              model: codexModel,
              effort,
              serviceTierForTurn: codexServiceTier(msg.codexSpeed),
              permissionMode: effectivePermissionMode,
              extraArgs: isStrategistConv ? codexStrategistMcpArgs(resolvedCwd) : [],
              threadId: session.codexThreadId,
              signal: ac.signal,
              onThread: (id) => {
                if (!isCurrentCodexTurn()) return;
                saveCodexThread(id, activeProfile?.id ?? null);
                send({ type: "session", sessionId: id, provider: "codex" });
              },
              onEvent: (ev) => { if (isCurrentCodexTurn()) send(ev); },
              onBoundary: (point) => { if (isCurrentCodexTurn()) applyNextCodexSteering(point); },
            });
            while (session.codexSteeringPromise) await session.codexSteeringPromise;
            if (!isCurrentCodexTurn()) return;
            if (run?.turn?.status === "failed") {
              throw new Error(codexTurnFailureMessage(run.turn.error?.message || "Codex turn failed"));
            }
            if (["interrupted", "aborted", "cancelled"].includes(run?.turn?.status)) {
              throw Object.assign(new Error("Codex 请求已取消"), { name: "AbortError" });
            }
            fallbackUnappliedSteering(codexDeliveryContext?.ownerToken, "runtime_finished_before_safe_point");
            send({ type: "result", subtype: "success", usage: run?.usage ?? null, provider: "codex" });
            send({ type: "done" });
            completeClientRequest("complete", requestId);
            return;
          }

          // 降级路径（CODEX_PERSISTENT=0）：每轮 spawn 一个 `codex exec`，
          // 文字和图片共用 SDK 生命周期，并续接同一个已保存的 thread ID。
          const codex = new Codex({
            ...CODEX_CLIENT_OPTIONS,
            config: {
              ...CODEX_CLIENT_OPTIONS.config,
              service_tier: codexServiceTier(msg.codexSpeed),
              ...(isStrategistConv ? {
                mcp_servers: {
                  orchestrator: {
                    command: process.execPath,
                    args: [ORCHESTRATOR_BRIDGE_PATH],
                    env: orchestratorBridgeEnv(resolvedCwd),
                  },
                },
              } : {}),
            },
          });
          const threadOptions = {
            workingDirectory: resolvedCwd,
            approvalPolicy: "never",
            sandboxMode: codexSandboxMode(effectivePermissionMode),
            ...(effort ? { modelReasoningEffort: effort } : {}),
            model: codexModel,
          };
          const thread = session.codexThreadId
            ? codex.resumeThread(session.codexThreadId, threadOptions)
            : codex.startThread(threadOptions);

          // 图片：base64 → 临时本地文件（codex-sdk 只支持 local_image）
          const imgList = codexImages;
          let input;
          if (imgList.length > 0) {
            const parts = [];
            for (const img of imgList) {
              // 只认得出来的这几种；认不出的一律当 png，别再拿 mediaType 后半段
              // 直接当扩展名——"image/svg+xml" 那样的会拼出一个非法文件名
              const ext = ({
                "image/jpeg": "jpg",
                "image/jpg": "jpg",
                "image/png": "png",
                "image/gif": "gif",
                "image/webp": "webp",
              })[String(img.mediaType || "").toLowerCase()] || "png";
              const tmpPath = join(DATA_DIR, `codex-img-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`);
              writeFileSync(tmpPath, Buffer.from(img.data, "base64"));
              codexTempImagePaths.push(tmpPath);
              parts.push({ type: "local_image", path: tmpPath });
            }
            parts.push({ type: "text", text: nonClaudePrompt });
            input = parts;
          } else {
            input = nonClaudePrompt;
          }

          const { events } = await thread.runStreamed(input, { signal: ac.signal });
          if (!isCurrentCodexTurn()) return;
          let codexResultSent = false;
          /* 见过的最后一条 thread error。codex 自己也是这么用的：真失败时把
             last_critical_error 搬进 turn.failed。这里留着是为了另一种收场——
             事件流断了却既没 turn.completed 也没 turn.failed（子进程半路没了），
             那时候报这条，比报一个不存在的成功强。 */
          let codexLastError = null;
          // 状态行上正挂着「正在重连…」，下一条真事件到了要把它换掉。
          let codexRetryShown = false;
          for await (const ev of events) {
            if (!isCurrentCodexTurn()) return;
            if (ev.type === "thread.started") {
              saveCodexThread(ev.thread_id, activeProfile?.id ?? null);
              send({ type: "session", sessionId: ev.thread_id, provider: "codex" });
            } else if (ev.type === "turn.started") {
              send({ type: "system", subtype: "status", status: "requesting" });
            } else if (ev.type === "item.started" || ev.type === "item.updated" || ev.type === "item.completed") {
              if (codexRetryShown) {
                send({ type: "system", subtype: "status", status: "requesting" });
                codexRetryShown = false;
              }
              sendCodexItemEvent(send, ev.type, ev.item);
            } else if (ev.type === "turn.completed") {
              send({ type: "result", subtype: "success", usage: ev.usage ?? null, provider: "codex" });
              codexResultSent = true;
            } else if (ev.type === "turn.failed") {
              throw new Error(codexTurnFailureMessage(ev.error?.message));
            } else if (ev.type === "error") {
              /* 不中断：codex 发完这条还在 Running，失败信号只有 turn.failed。
                 理由和那几条文案的来历写在 providers/codex.js 的 retryStatusText 上面。 */
              const message = ev.message || "Codex 请求失败";
              codexLastError = message;
              const retryStatus = codexRetryStatusText(message);
              if (retryStatus) {
                send({ type: "system", subtype: "stream_retry", text: retryStatus });
                codexRetryShown = true;
              } else {
                // 重连以外的提醒照旧显示成卡片，也照旧进历史。
                sendCodexItemEvent(send, "item.completed", { type: "error", message });
              }
            }
          }
          if (!isCurrentCodexTurn()) return;
          if (!codexResultSent && codexLastError) throw new Error(codexTurnFailureMessage(codexLastError));
          if (!codexResultSent) send({ type: "result", subtype: "success", provider: "codex" });
          send({ type: "done" });
          completeClientRequest("complete", requestId);
        } catch (err) {
          if (!isCurrentCodexTurn()) return;
          pauseSteeringOwner(codexDeliveryContext?.ownerToken, "runtime_failed");
          if (err?.name === "AbortError") {
            send({ type: "stopped" });
            completeClientRequest("stopped", requestId);
          } else {
            send({ type: "error", text: String(err) });
            send({ type: "done" });
            completeClientRequest("error", requestId);
          }
        } finally {
          /* 这一轮被顶掉时，for-await 是提前 return 出来的，codex 子进程可能还
             攥着那几张图。先掐了它再删：它的输出反正没人要，留着只是继续烧额度。 */
          if (!isCurrentCodexTurn()) { try { ac.abort(); } catch { /* 已经停了就算了 */ } }
          while (session.codexSteeringPromise) await session.codexSteeringPromise;
          for (const tmpPath of [...codexTempImagePaths, ...(codexDeliveryContext?.steeringImagePaths || [])]) {
            try {
              unlinkSync(tmpPath);
            } catch {
              /* Windows 上文件还被子进程占着就删不掉。隔一拍再试一次，
                 再不行也不能在收尾里抛出去——那会连带 drain 一起断掉。 */
              setTimeout(() => {
                try { unlinkSync(tmpPath); } catch { /* 认了 */ }
              }, 2_000).unref?.();
            }
          }
          if (session.abortCtrl === ac) session.abortCtrl = null;
          deliverSessionsSnapshot();
          scheduleQueuedClientPromptDrain();
        }
      })();
      return { state: "started" };
    }

    const collectAskUserQuestionInput = async (input, context = {}) => {
      const answer = await waitForAskUserQuestionAnswer(input, context);
      const updatedInput = { ...input, questions: answer.questions };
      if (answer.response && Object.keys(answer.answers).length === 0) {
        updatedInput.response = answer.response;
      } else {
        updatedInput.answers = answer.answers;
      }
      return updatedInput;
    };

    options.hooks = {
      ...(options.hooks ?? {}),
      PreToolUse: [
        ...((options.hooks?.PreToolUse) ?? []),
        ...(isStrategistConv || workerTicket ? [{
          hooks: [async hookInput => {
            const name = String(hookInput.tool_name || "");
            let decision;
            if (workerTicket) {
              const current = ticketStore.get(workerTicket.id);
              const scopes = orchestrator.attemptScopes(workerTicket.id, msg.workerAttempt);
              decision = !scopes || current?.status === "stopping"
                ? { reason: "工单执行轮次已终止" }
                : workerToolDecision(workerTicket, name, hookInput.tool_input, DEFAULT_CWD, scopes, { allowOutsideVault: ALLOW_MACHINE_ACCESS });
            } else {
              decision = READ_ONLY_TOOLS.includes(name) || name.startsWith("mcp__orchestrator__")
                || (localSchedulerScope && name.startsWith("mcp__scheduler__"))
                ? {} : { reason: "Fellow 主对话仅使用只读与任务调度工具" };
              if (session.activeForegroundDeliveryContext?.reportReceipt && /^mcp__orchestrator__(?:dispatch_task|stop_ticket|message_ticket)$/.test(name)) {
                decision = { reason: "自动汇报期间不执行工单动作" };
              }
            }
            return { hookSpecificOutput: {
              hookEventName: "PreToolUse",
              ...(decision.reason ? { permissionDecision: "deny", permissionDecisionReason: decision.reason }
                : decision.input ? { permissionDecision: "allow", updatedInput: decision.input } : {}),
            } };
          }],
        }] : []),
        {
          matcher: ASK_USER_QUESTION_TOOL,
          hooks: [async (hookInput, toolUseID, hookContext = {}) => {
            if (hookInput?.tool_name !== ASK_USER_QUESTION_TOOL) return {};
            const existingInput = hookInput.tool_input && typeof hookInput.tool_input === "object"
              ? hookInput.tool_input
              : {};
            if (existingInput.answers || existingInput.response) {
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "allow",
                  updatedInput: existingInput,
                },
              };
            }
            const updatedInput = await collectAskUserQuestionInput(existingInput, {
              signal: hookContext.signal,
              toolUseID: hookInput.tool_use_id ?? toolUseID,
            });
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                updatedInput,
              },
            };
          }],
        },
      ],
    };

    options.canUseTool = async (toolName, input, context = {}) => {
      if (workerTicket && toolName !== ASK_USER_QUESTION_TOOL) {
        const current = ticketStore.get(workerTicket.id);
        const scopes = orchestrator.attemptScopes(workerTicket.id, msg.workerAttempt);
        if (!scopes || current?.status === "stopping") return { behavior: "deny", message: "工单执行轮次已终止" };
        const decision = workerToolDecision(workerTicket, toolName, input, DEFAULT_CWD, scopes, { allowOutsideVault: ALLOW_MACHINE_ACCESS });
        return decision.reason ? { behavior: "deny", message: decision.reason }
          : { behavior: "allow", updatedInput: decision.input || input };
      }
      if (toolName !== ASK_USER_QUESTION_TOOL) {
        console.warn(`[Web Agent] Permission escalation denied for tool: ${toolName} (mode: ${permissionMode})`);
        return {
          behavior: "deny",
          message: `此环境无法弹出「${toolName}」的人工授权确认。若这一步必不可少，请改用 ${ASK_USER_QUESTION_TOOL} 向用户说明并询问；若有不需要额外授权的替代方案，请直接采用。不要因此放弃整个任务。`,
        };
      }
      if (input?.answers || input?.response) {
        return {
          behavior: "allow",
          updatedInput: input,
          decisionClassification: "user_temporary",
        };
      }
      return {
        behavior: "allow",
        updatedInput: await collectAskUserQuestionInput(input, context),
        decisionClassification: "user_temporary",
      };
    };

    const buildRecoveryMsg = () => {
      /* 旧会话续不上（多半是换过账号或模型，对方不认里面的思考签名），只能开新会话。
         新会话什么都不记得：按这个对话的历史整段补，别家经手的轮次和做过的操作都在
         里面；SDK 自己那份记录只有 Claude 经手的几轮，对话历史是空的时候才退回去用它。 */
      let injected = withConversationContext(msg.prompt, priorMessages, { ...contextOptions, resume: false });
      if (injected === msg.prompt) {
        const history = extractSessionTextHistory(session.sessionId);
        if (history.length === 0) return null;
        const historyText = history
          .map(turn => `${turn.role === "user" ? "用户" : "助手"}：${turn.text}`)
          .join("\n");
        injected = `以下是本次对话此前的历史记录（供你延续上下文）：\n${historyText}\n\n用户：${msg.prompt}`;
      }
      const recoveredContent = content
        .filter(block => block.type !== "text")
        .concat([{ type: "text", text: injected }]);
      return {
        type: "user",
        message: { role: "user", content: recoveredContent },
        parent_tool_use_id: null,
        priority: "next",
      };
    };

    const runtimeSignature = crypto.createHash("sha256").update(JSON.stringify({
      conversationId: session.activeHistoryConversationId,
      cwd: resolvedCwd,
      effort,
      provider: activeProfile?.provider ?? "claude",
      profileId: activeProfile?.id ?? null,
      baseUrl: activeProfile?.baseUrl ?? null,
      apiKey: activeProfile?.apiKey ?? null,
      opusModel: activeProfile?.opusModel ?? null,
      sonnetModel: activeProfile?.sonnetModel ?? null,
      haikuModel: activeProfile?.haikuModel ?? null,
      allowDangerouslySkipPermissions: options.allowDangerouslySkipPermissions,
      schedulerScope: localSchedulerScope,
      conversationRole,
      workerAttempt: msg.workerAttempt || null,
    })).digest("hex");
    const turnConversationId = session.activeHistoryConversationId;
    const turnEpoch = ++session.claudeTurnEpoch;
    const isCurrentTurn = () => turnEpoch === session.claudeTurnEpoch && session.claudeTurnCompletionPending;

    session.claudeTurnCompletionPending = true;
    session.claudeStopRequested = false;
    session.claudeErrorHandled = false;
    session.claudeRecoveryContext = {
      attempted: false,
      buildMessage: buildRecoveryMsg,
      options,
      signature: runtimeSignature,
      conversationId: turnConversationId,
      route: turnRoute,
    };

    (async () => {
      try {
        if (!isCurrentTurn()) return;
        if (session.claudeRuntime.started && session.claudeRuntimeSignature !== runtimeSignature) {
          if (session.claudeRuntime.taskIds.size > 0) {
            send({
              type: "error",
              text: "当前对话仍有后台任务运行，暂不能切换工作目录、账号、推理强度、权限能力或调度模式。请等待任务完成，或重置/新建对话后再切换。",
            });
            finishClaudeTurn();
            return;
          }
          session.claudeRuntime.close();
          forgetClaudeRuntimeBinding();
        }

        if (!session.claudeRuntime.started) {
          if (!isCurrentTurn()) return;
          session.claudeRuntime.start(options, { conversationId: turnConversationId, workerAttempt: msg.workerAttempt });
          noteClaudeRuntimeStarted(runtimeSignature, turnConversationId, options, turnRoute);
          if (isStrategistConv) {
            session.lastStrategistBoardFingerprint = strategistBoardBlock;
            session.lastStrategistMemoryFingerprint = strategistMemoryBlock;
          }
        } else {
          // 同一个账号接着用这个进程；模型可能换了，标注跟着更新
          session.claudeRuntimeRoute = turnRoute;
          // 常驻 Claude 进程复用时不会重读 options.systemPrompt：若后台任务盘面发生了变化或切到了微信渠道，通过 userMsg 补入轻量增量
          if (isStrategistConv && nonClaudeStrategistPrefix?.prefix) {
            const firstTextBlock = Array.isArray(userMsg?.message?.content)
              ? userMsg.message.content.find(b => b?.type === "text" && typeof b.text === "string")
              : null;
            if (firstTextBlock && !firstTextBlock.text.startsWith(nonClaudeStrategistPrefix.prefix)) {
              firstTextBlock.text = `${nonClaudeStrategistPrefix.prefix}${firstTextBlock.text}`;
            }
          }
          /* 复用现成的进程。这两个 setter 各是一趟到子进程的同步往返，而绝大
             多数轮次这两个值跟上一轮一模一样——无条件发一遍就是白等，直接
             加在首字延迟上。所以只在真的变了才发。

             赋值放在 await 之后：setter 抛了就不算应用过，下一轮还会重试。 */
          const nextModel = msg.model || undefined;
          if (session.claudeRuntimeAppliedPermissionMode !== options.permissionMode) {
            await session.claudeRuntime.query.setPermissionMode(options.permissionMode);
            session.claudeRuntimeAppliedPermissionMode = options.permissionMode;
            if (!isCurrentTurn()) return;
          }
          if (session.claudeRuntimeAppliedModel !== nextModel) {
            await session.claudeRuntime.query.setModel(nextModel);
            session.claudeRuntimeAppliedModel = nextModel;
            if (!isCurrentTurn()) return;
          }
        }

        if (!isCurrentTurn()) return;
        session.claudeRuntime.send(userMsg);
      } catch (error) {
        if (!isCurrentTurn()) return;
        send({ type: "error", text: String(error) });
        finishClaudeTurn();
      }
    })();
    return { state: "started" };

  
    });
}

http.listen(PORT, HOST, () => {
  console.log(`claude-chat listening on ${HOST}:${PORT}`);
});
