/**
 * Codex provider —— OpenAI Codex SDK 的事件归一化。
 *
 * Codex 吐的是 thread item（agent_message / reasoning / command_execution /
 * mcp_tool_call / web_search / file_change / todo_list / error），带
 * item.started | item.updated | item.completed 三个生命周期阶段。
 * 这里把它们翻译成 wire.js 那套统一事件。
 *
 * 全部是纯函数：给定 item 就能算出该发什么，不读任何全局状态。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as wire from "./wire.js";

export const PROVIDER_ID = "codex";
export const DEFAULT_CHAT_MODEL = "gpt-6.2-sol";
export const DEFAULT_CHAT_EFFORT = "high";
const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const FALLBACK_EFFORTS = REASONING_LEVELS.slice(0, 4);
const FALLBACK_FAST_MODELS = new Set(["gpt-6-astra", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"]);

export function isAuthAvailable() {
  const authFile = join(homedir(), ".codex", "auth.json");
  if (!existsSync(authFile)) return false;
  try {
    const auth = JSON.parse(readFileSync(authFile, "utf8"));
    return !!(auth.tokens?.access_token || auth.OPENAI_API_KEY);
  } catch { return false; }
}

export function sandboxMode(permissionMode) {
  if (permissionMode === "plan") return "read-only";
  if (permissionMode === "bypassPermissions") return "danger-full-access";
  return "workspace-write";
}

/* ── 模型目录 ────────────────────────────────────────────────
   有哪些 GPT 可选，唯一的真相源是 Codex CLI 自己维护的
   ~/.codex/models_cache.json：它带 etag 向 OpenAI 要清单，进程起来时刷一次
   写回磁盘。所以这边既不用起进程，也不用手写一张表——读那个文件就是最新的，
   GPT-6 上线的那天菜单自己就有了，一行代码都不用改。

   文件里每个模型的字段，用到的是这几个：
     slug                 传给 SDK 的模型名
     display_name         菜单上显示的名字（GPT-6-Astra）
     description          一句话说明（英文，中文对照见 MENU_DESCS）
     visibility           "list" 才上菜单，"hide" 的是内部模型（gpt-reserve、
                          codex-auto-review），能跑但不该让人选
     priority             OpenAI 给的推荐顺序，越小越靠前
     upgrade              非 null = 官方已标记弃用并给了替代（gpt-5.4-mini →
                          gpt-5.6-luna），这种不该再出现在菜单上

   菜单只列最新一代：取排第一的那个模型的大版本号（gpt-6-astra → 6），只留同
   代的，不限制数量，避免上新模型挤掉仍可用的选项。清单里连 gpt-5.6、gpt-5.5 这些上一代也在，混着列
   反而不知道该选哪个；GPT-7 出来时菜单自己就换成 7 系。目录本身保留全
   部（含 hide 和弃用的）——用户对话里还选着旧模型时，要认得出它属于这个账号。

   有一点要记住：这个文件是「最后一个跑过的 codex 客户端」写的，而 OpenAI 给
   哪些模型是按客户端版本发的。实测 0.144.6 拿回来的清单里根本没有 gpt-6-astra，
   0.153.4 才有，两个版本交替跑会把同一个文件写来写去。桌面端每跑一轮 Codex，
   用的都是 @openai/codex-sdk 自带的那个二进制，所以这份缓存最终会跟本应用的
   SDK 版本对齐——菜单上列出来的，就是这边真跑得起来的。菜单里少了新模型时，
   先看 package.json 里的 SDK 版本，不是这段解析的问题。 */

export const MODELS_CACHE_FILE = join(homedir(), ".codex", "models_cache.json");

/* 兜底表：只有「没装 Codex CLI 或那个缓存文件读不出来」时才用得上。 */
const FALLBACK_CATALOG = [
  { model: "gpt-6-astra",   label: "GPT-6-Astra",   desc: "Our most capable model for complex, demanding work.", rank: 1,  listed: true },
  { model: DEFAULT_CHAT_MODEL, label: "GPT-6.2 Sol", desc: "Fast, go-to model for coding and everyday work.", rank: 2, listed: true, efforts: REASONING_LEVELS, fast: true },
  { model: "gpt-6-sol",     label: "GPT-6-Sol",     desc: "GPT-6 Sol Codex model.",                              rank: 2,  listed: true },
  { model: "gpt-6.1-terra", label: "GPT-6.1 Terra", desc: "Fast, efficient visual reasoning, computer use, and clear writing.", rank: 3, listed: true },
  { model: "gpt-6-luna",    label: "GPT-6-Luna",    desc: "GPT-6 Luna Codex model.",                             rank: 4,  listed: true },
  { model: "gpt-5.6-sol",   label: "GPT-5.6-Sol",   desc: "Reliable agentic workhorse for everyday tasks.",      rank: 4,  listed: true },
  { model: "gpt-5.6-terra", label: "GPT-5.6-Terra", desc: "Balanced agentic coding model for everyday work.",    rank: 7,  listed: true },
  { model: "gpt-5.6-luna",  label: "GPT-5.6-Luna",  desc: "Fast and affordable agentic coding model.",           rank: 8,  listed: true },
  { model: "gpt-5.5",       label: "GPT-5.5",       desc: "Proven previous-generation model.",                   rank: 12, listed: true },
];

// 菜单上的中文说明。认不出的新模型退回缓存里那句英文 description——宁可英文，
// 也不要为了凑中文把新模型挡在菜单外面。
const MENU_DESCS = [
  [/^gpt-6\.1-terra$/, "视觉理解与写作"],
  [/astra$/, "旗舰最强"],
  [/sol$/,   "综合可靠"],
  [/terra$/, "均衡通用"],
  [/luna$/,  "快速经济"],
  [/mini$/,  "轻量快速"],
];

let _catalog = null;        // setCatalog 灌进来的那份，null = 还没读到过
let _cacheStamp = null;     // 上次读进来的文件指纹，用来跳过没变化的重复解析

/** 现在生效的模型目录，[{ model, label, desc, rank, listed }]。 */
export function getCatalog() {
  return _catalog ?? FALLBACK_CATALOG;
}

/** 目录是不是真读到过（false = 还在用兜底表）。 */
export function hasLiveCatalog() {
  return _catalog !== null;
}

/** 换一份目录。空的、认不出来的一律拒绝，宁可留着旧的也别让菜单空掉。 */
export function setCatalog(models) {
  const normalized = normalizeCatalog(models);
  if (!normalized) return false;
  _catalog = normalized;
  return true;
}

/** 测试用：退回兜底表。 */
export function _resetCatalog() {
  _catalog = null;
  _cacheStamp = null;
}

function normalizeCatalog(models) {
  if (!Array.isArray(models)) return null;
  const out = [];
  const seen = new Set();
  for (const raw of models) {
    const model = String(raw?.model ?? "").trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const rank = Number.isFinite(raw?.rank) ? Number(raw.rank) : Number.MAX_SAFE_INTEGER;
    out.push({
      model,
      label: String(raw?.label ?? "").trim() || model,
      desc: String(raw?.desc ?? "").trim(),
      rank,
      listed: raw?.listed !== false,
      efforts: Array.isArray(raw?.efforts) ? REASONING_LEVELS.filter(level => raw.efforts.includes(level)) : null,
      fast: typeof raw?.fast === "boolean" ? raw.fast : null,
    });
  }
  out.sort((a, b) => a.rank - b.rank);
  return out.length ? out : null;
}

/**
 * models_cache.json 的内容 → [{ model, label, desc, rank, listed }]。
 * 一个都认不出来时返回 null（文件被写坏、格式换了），让调用方留着旧目录。
 */
export function parseModelsCache(json) {
  const models = Array.isArray(json?.models) ? json.models : null;
  if (!models) return null;
  return normalizeCatalog(models.map(entry => ({
    model: entry?.slug,
    label: entry?.display_name,
    desc: entry?.description,
    rank: entry?.priority,
    efforts: Array.isArray(entry?.supported_reasoning_levels)
      ? entry.supported_reasoning_levels.map(level => level?.effort) : null,
    fast: Array.isArray(entry?.service_tiers)
      ? entry.service_tiers.some(tier => tier?.id === "priority") : null,
    // hide 的是内部模型，被官方标了 upgrade 的是等着下线的，两种都不上菜单
    listed: entry?.visibility === "list" && !entry?.upgrade,
  })));
}

/**
 * 读一次本地缓存文件。永不抛：没装 CLI、文件被写了一半、JSON 坏了，都返回 null。
 * 文件没变过（mtime + 大小相同）时返回 undefined，表示「不用重新灌了」——这个
 * 文件 240KB 出头，没必要每次请求都解析一遍。
 */
export function readModelsCache(file = MODELS_CACHE_FILE) {
  try {
    if (!existsSync(file)) return null;
    const { mtimeMs, size } = statSync(file);
    const stamp = `${file}:${mtimeMs}:${size}`;
    if (stamp === _cacheStamp) return undefined;
    const parsed = parseModelsCache(JSON.parse(readFileSync(file, "utf8")));
    if (parsed) _cacheStamp = stamp;
    return parsed;
  } catch { return null; }
}

/** 读缓存并灌进目录；返回目录是不是真的换了一份。 */
export function refreshCatalog(file = MODELS_CACHE_FILE) {
  const models = readModelsCache(file);
  if (models === undefined) return false;   // 文件没动过
  return setCatalog(models);
}

// gpt-6-astra → "6"，gpt-5.6-sol → "5"；认不出版本号的返回 null
function generationOf(model) {
  return /^gpt-(\d+)/.exec(model)?.[1] ?? null;
}

/** 菜单上要显示的模型：最新一代，按 OpenAI 的推荐顺序，带好展示用的名字和说明。 */
export function menuModels() {
  const listed = getCatalog().filter(entry => entry.listed);
  const latest = generationOf(listed[0]?.model ?? "");
  const sameGen = latest ? listed.filter(entry => generationOf(entry.model) === latest) : listed;
  return sameGen.map((entry) => {
    const desc = MENU_DESCS.find(([pattern]) => pattern.test(entry.model))?.[1] ?? entry.desc;
    return {
      model: entry.model,
      label: entry.label,
      name: entry.label,
      desc: desc || entry.label,
      efforts: entry.efforts ?? FALLBACK_EFFORTS,
      fast: entry.fast ?? FALLBACK_FAST_MODELS.has(entry.model),
    };
  });
}

/** 目录里全部模型名（含 hide 和已弃用的）——用来反推「这个模型属于哪个账号」。 */
export function knownModels() {
  return getCatalog().map(entry => entry.model);
}

/**
 * 账号卡片和普通对话使用的三档模型。模型菜单和派单各自从目录取值。
 */
export function defaultModels() {
  const menu = menuModels();
  const first = menu[0]?.model ?? FALLBACK_CATALOG[0].model;
  return {
    opusModel: first,
    sonnetModel: menu.find(item => item.model === DEFAULT_CHAT_MODEL)?.model ?? menu[1]?.model ?? first,
    haikuModel: menu[menu.length - 1]?.model ?? first,
  };
}

export function defaultDispatchModel() {
  const listed = getCatalog().filter(entry => entry.listed);
  return listed.find(entry => entry.model.endsWith("-sol"))?.model
    ?? listed.find(entry => entry.model.endsWith("-terra"))?.model
    ?? listed.find(entry => /-(?:luna|mini)$/.test(entry.model))?.model
    ?? null;
}

export function itemText(item) {
  if (!item) return "";
  if (typeof item.text === "string") return item.text;
  if (typeof item.message === "string") return item.message;
  return "";
}

/** Codex 的 item.type 映射到前端工具卡片认识的名字。 */
export function toolName(item) {
  if (!item) return "tool";
  if (item.type === "command_execution") return "Bash";
  if (item.type === "mcp_tool_call") return item.tool || "mcp";
  if (item.type === "web_search") return "web_search";
  if (item.type === "file_change") return "apply_patch";
  return item.type || "tool";
}

export function toolInput(item) {
  if (!item) return {};
  if (item.type === "command_execution") return { command: item.command || "" };
  if (item.type === "mcp_tool_call") return item.arguments ?? {};
  if (item.type === "web_search") return { query: item.query || "" };
  if (item.type === "file_change") return { changes: item.changes || [], status: item.status };
  if (item.type === "todo_list") return { items: item.items || [] };
  return item;
}

/* codex 把启动期的提醒也塞进 error item（SDK 的类型注释写明 ErrorItem 是
   "non-fatal error surfaced as an item"），它们在每一轮的最前面出现，内容每次
   都一样，也不影响这轮跑不跑得完。原样渲染的话，桌面端每开一轮对话都先弹一张
   红色的「Codex 错误」卡片——用户在聊天界面里也做不了什么。

   所以这几条按内容丢掉，别的 error item 一律照旧显示。前缀写全、逐条列出，
   不用模糊匹配：宁可漏过一条新的提醒，也不能把真错误吞了。
   （第一条 codex 自己有开关，server.js 已经用 --config 关掉；这里留着是为了
   万一那个开关哪天改名，界面上不至于又开始弹。原文在 ~/.codex/log 里还在。） */
const STARTUP_NOTICE_PREFIXES = [
  "Under-development features enabled:",
  "Skill descriptions were shortened",
];

/** 这条 error item 是不是启动期的提醒（而不是真出了错）。 */
export function isStartupNotice(item) {
  if (item?.type !== "error") return false;
  const message = String(item.message ?? "").trim();
  return STARTUP_NOTICE_PREFIXES.some(prefix => message.startsWith(prefix));
}

/* ── thread error：不是这一轮失败 ──────────────────────────
   `codex exec --json` 的 ThreadEvent 里 type="error" 只是一条通知。上游
   exec/src/event_processor_with_jsonl_output.rs 里，ServerNotification::Error
   推完 ThreadEvent::Error 之后返回的是 CodexStatus::Running，同时把它记进
   last_critical_error；真失败时 turn.failed 会 `.or_else(last_critical_error)`
   把这条消息原样带上。所以这一轮的失败信号只有 turn.failed 一个，error 事件
   一律不该中断它。

   最常见的一条是断流重连（core/src/responses_retry.rs）：

     Reconnecting... 2/5 (stream disconnected before completion: websocket
     closed by server before response.completed)

   通知发完是 sleep 一下接着重试；5 次用尽后还有一层兜底，会从 WebSocket 降级
   回 HTTPS 再来一轮。把它当致命错误中断，等于在 codex 刚说「我在重连」的那一刻
   掐掉整轮——后面 3 次重试和那次降级一次都走不到。release 构建里第 1 次重试是
   静默的，所以人看到的第一条永远是 2/5。

   （0.153 起 ChatGPT 通道走 wss://chatgpt.com/backend-api/codex/responses，
   经代理时这类断流比以前常见，而这个传输方式在本地关不掉：内置 openai provider
   不允许被 model_providers 覆盖，features.responses_websockets 也不起作用。） */
const RETRY_STATUS_TEXTS = [
  [/^Reconnecting\.\.\.\s*(\d+)\s*\/\s*(\d+)/,   m => `连接中断，正在重连（${m[1]}/${m[2]}）…`],
  [/^Reconnecting\.\.\.\s*waiting for network/,  () => "等待网络恢复…"],
  [/^Falling back from WebSockets/,              () => "连接不稳，改用 HTTPS 重试…"],
];

/**
 * 这条 thread error 是不是传输层的重连/降级通知。
 *
 * 是的话返回该显示在状态行上的中文；不是则返回 null，按真错误显示成卡片。
 * 两种都不该中断这一轮。
 */
export function retryStatusText(message) {
  const text = String(message ?? "").trim();
  for (const [pattern, format] of RETRY_STATUS_TEXTS) {
    const matched = text.match(pattern);
    if (matched) return format(matched);
  }
  return null;
}

/**
 * turn.failed 报给用户的那句话。
 *
 * 重试用尽时 codex 把 last_critical_error 原样搬进 turn.failed，于是错误里写着
 * 「Reconnecting... 5/5」——一句正在重连的话，出现在已经不再重连的时刻。这里换
 * 成说人话的，原文留在后面，排查时还找得回来。
 */
export function turnFailureMessage(message) {
  const text = String(message ?? "").trim();
  if (!text) return "Codex 请求失败";
  return retryStatusText(text)
    ? `与 ChatGPT 的连接反复中断，这一轮没能完成。原文：${text}`
    : text;
}

/** 一个已完成的 item 对应的历史内容块；null 表示这个 item 不进历史。 */
export function contentBlock(item) {
  if (!item) return null;
  const raw = item;
  if (item.type === "agent_message") {
    const text = itemText(item);
    return text ? wire.textBlock(text, raw) : null;
  }
  if (item.type === "reasoning") {
    const thinking = itemText(item);
    return thinking ? wire.thinkingBlock(thinking, raw) : null;
  }
  if (item.type === "mcp_tool_call") {
    return wire.mcpToolResultBlock({
      content: item.result?.content ?? item.result ?? item.error ?? null,
      raw,
    });
  }
  if (item.type === "command_execution") {
    return wire.toolResultBlock({ content: item.aggregated_output || "", raw });
  }
  if (item.type === "error") {
    if (isStartupNotice(item)) return null;
    return wire.providerBlock(PROVIDER_ID, "error", raw, { message: item.message || "Codex item error" });
  }
  return wire.providerBlock(PROVIDER_ID, item.type, raw);
}

const TOOL_ITEM_TYPES = new Set(["command_execution", "mcp_tool_call", "web_search", "file_change"]);
const PROGRESS_ITEM_TYPES = new Set(["command_execution", "mcp_tool_call", "todo_list"]);

/**
 * 一条 Codex 生命周期事件该发给前端的 wire 事件列表（可能为空）。
 *
 * 之所以返回数组而不是直接 send：纯函数可以单测，喂一段录制的 item 流就能
 * 断言归一化结果。原先内联在 server.js 里时，这段逻辑只能靠人肉跑起来验证。
 */
/* ── app-server 的形状 → SDK 的形状 ──────────────────────────
   历史常驻实现（codex-runtime.js，现仅用于回归测试）走的是 `codex app-server` 的 JSON-RPC，
   通知和 item 跟 SDK 的 thread event 同源，但命名风格换了一套：

     item.completed          ←→  item/completed
     agent_message           ←→  agentMessage
     aggregated_output       ←→  aggregatedOutput
     reasoning.text（一段）   ←→  reasoning.content（一个数组）
     todo_list.items         ←→  plan.text

   在这里翻回 SDK 的形状，下面 itemEvents 那套就一个字都不用改，前端和历史
   自然也不用动。翻不出来的 item 类型返回 null，调用方直接跳过——app-server
   比 SDK 多出好些新类型（subAgentActivity、imageGeneration…），一股脑塞给
   前端只会渲染成一堆看不懂的卡片。 */

const APP_SERVER_ITEM_TYPES = {
  agentMessage: "agent_message",
  reasoning: "reasoning",
  commandExecution: "command_execution",
  mcpToolCall: "mcp_tool_call",
  webSearch: "web_search",
  fileChange: "file_change",
  plan: "todo_list",
};

/** item/started | item/updated | item/completed → SDK 的那三个名字。 */
export function fromAppServerMethod(method) {
  if (method === "item/started") return "item.started";
  if (method === "item/updated") return "item.updated";
  if (method === "item/completed") return "item.completed";
  return null;
}

/** app-server 的 item → SDK 形状的 item；认不出的类型给 null。 */
export function fromAppServerItem(item) {
  const type = APP_SERVER_ITEM_TYPES[item?.type];
  if (!type) return null;
  const out = { ...item, type };
  if (type === "reasoning") {
    /* SDK 那边 reasoning 是一整段文字，这边是按段落切开的数组。
       content 是完整的推理，summary 是模型自己给的摘要；有 content 用
       content，没有才退回 summary（高强度档位下只发 summary）。 */
    const parts = Array.isArray(item.content) && item.content.length ? item.content : item.summary;
    out.text = Array.isArray(parts) ? parts.filter(Boolean).join("\n") : (parts ?? "");
  }
  if (type === "command_execution") {
    out.aggregated_output = item.aggregatedOutput ?? item.aggregated_output ?? "";
  }
  if (type === "todo_list") {
    // plan 只有一段 markdown 文本，没有 SDK 那种结构化的 items 数组
    out.items = Array.isArray(item.items) ? item.items : [];
    out.text = typeof item.text === "string" ? item.text : "";
  }
  return out;
}

export function itemEvents(eventType, item) {
  if (!item) return [];

  if (eventType === "item.started") {
    if (TOOL_ITEM_TYPES.has(item.type)) {
      const use = {
        id: item.id ?? "",
        name: toolName(item),
        serverName: item.server ?? null,
        input: toolInput(item),
        provider: PROVIDER_ID,
        raw: item,
      };
      return [item.type === "mcp_tool_call" ? wire.mcpToolUse(use) : wire.serverToolUse(use)];
    }
    if (item.type === "reasoning") {
      const block = contentBlock(item);
      return block ? [wire.assistantMessage([block])] : [];
    }
    return [];
  }

  if (eventType === "item.updated") {
    return PROGRESS_ITEM_TYPES.has(item.type)
      ? [wire.toolProgress({ provider: PROVIDER_ID, itemType: item.type, raw: item })]
      : [];
  }

  if (eventType === "item.completed") {
    const block = contentBlock(item);
    return block ? [wire.assistantMessage([block])] : [];
  }

  return [];
}
