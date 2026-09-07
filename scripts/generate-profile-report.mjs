/**
 * 多模型 AI 画像报告生成
 *
 * 读取 data/author-context.json，用指定 AI 模型生成画像报告，
 * 输出到 data/reports/{model-id}.json 并更新 manifest.json。
 *
 * 用法:
 *   node scripts/generate-profile-report.mjs                  # 用默认 AI 模型生成
 *   node scripts/generate-profile-report.mjs --model=gpt-6    # 指定模型 ID
 *   node scripts/generate-profile-report.mjs --all            # 遍历所有注册模型
 *   node scripts/generate-profile-report.mjs --no-ai          # 规则模板兜底
 *   node scripts/generate-profile-report.mjs --dry-run         # 只构建 prompt 并写到 .cache/profile-prompt-preview.md
 *
 * 模型来源（.profile-models.json 每个条目的 transport 字段）：
 *   - "http"（默认）：OpenAI 兼容 /chat/completions，需 baseUrl + apiKey，可选 apiModel（发给 API 的模型名，默认取 id）
 *   - "cli"：调用本机已登录的 agent CLI（claude / codex / grok / kimi），需 cli + cliModel，不需要 apiKey
 */

import fs from "fs/promises";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { createHash } from "crypto";
import { loadEnv } from "./utils/load-env.mjs";
import { hasAnyAge } from "./utils/privacy.mjs";

const SCRIPT_DIR = import.meta.dirname;
const ROOT_DIR = path.join(SCRIPT_DIR, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CONTEXT_FILE = path.join(DATA_DIR, "author-context.json");
const REPORTS_DIR = path.join(DATA_DIR, "reports");
const MANIFEST_FILE = path.join(REPORTS_DIR, "manifest.json");
const MODELS_CONFIG_FILE = path.join(ROOT_DIR, ".profile-models.json");
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_CLI_TIMEOUT_MS = 1_200_000;
const MAX_API_RETRIES = 3;
const MAX_GENERATION_ATTEMPTS = 2;
const MAX_CONCURRENCY = 6;
const PROMPT_PREVIEW_FILE = path.join(ROOT_DIR, ".cache", "profile-prompt-preview.md");
const PROFILE_PROMPT_VERSION = "v5-ai-narrator";
const DISCLOSURE_POLICY_VERSION = "public-facts-v1";

// ─── 模型配置加载 ────────────────────────────────────────────

async function loadModelConfig() {
  try {
    const raw = await fs.readFile(MODELS_CONFIG_FILE, "utf-8");
    const config = JSON.parse(raw);
    if (!Array.isArray(config?.models)) {
      throw new Error(".profile-models.json 中缺少 models 数组");
    }
    // 只返回 enabled 的模型
    return config.models.filter((m) => m.enabled !== false);
  } catch (err) {
    if (err.code === "ENOENT") {
      console.error(
        `❌ 未找到 .profile-models.json\n` +
          `   请复制 .profile-models.example.json 为 .profile-models.json 并填入真实 API Key：\n` +
          `   cp .profile-models.example.json .profile-models.json`,
      );
    } else {
      console.error(`❌ 读取 .profile-models.json 失败: ${err.message}`);
    }
    process.exit(1);
  }
}

// ─── CLI 参数 ────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  let modelId = null;
  for (const arg of args) {
    if (arg.startsWith("--model=")) {
      modelId = arg.slice("--model=".length).trim();
    }
  }
  return {
    modelId,
    all: args.includes("--all"),
    noAI: args.includes("--no-ai"),
    force: args.includes("--force"),
    dryRun: args.includes("--dry-run"),
  };
}

// ─── 工具函数 ────────────────────────────────────────────────

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
}

function truncate(text, max = 120) {
  if (!text) return "";
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function sanitizeThemeSourceText(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/[#*_`<>()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripMarkdown(text) {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/[#>*_\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactText(text, max = 60) {
  return truncate(stripMarkdown(String(text ?? "")), max);
}

function normalizeUrl(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    if (parsed.pathname !== "/") {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function computeContextHash(context) {
  if (context?.contextHash) return String(context.contextHash);
  const payload = { ...context };
  delete payload.contextHash;
  return createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithConcurrency(taskFns, limit) {
  const results = new Array(taskFns.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < taskFns.length) {
      const idx = nextIdx++;
      try {
        results[idx] = { status: "fulfilled", value: await taskFns[idx]() };
      } catch (err) {
        results[idx] = { status: "rejected", reason: err };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, taskFns.length) }, () => worker()),
  );
  return results;
}

function tokenize(text) {
  const raw = sanitizeThemeSourceText(text);
  const tokens = raw.match(/[A-Za-z][A-Za-z0-9.+#-]{1,}|[\u4e00-\u9fa5]{2,6}/g) ?? [];
  const stop = new Set([
    "可以", "这个", "那个", "一些", "以及", "并且", "如果", "因为", "所以", "还是",
    "一个", "我们", "他们", "你们", "自己", "进行", "使用", "通过", "关于", "相关",
    "作者", "文章", "项目", "内容", "技术", "博客", "推文", "最近", "持续", "方式",
    "小时", "支持", "采用", "开箱", "体验", "实现", "喜欢", "感觉", "东西", "更新",
    "完成", "开始", "准备", "今天", "昨天", "继续",
    "http", "https", "www", "com", "cn", "net", "org", "t", "co", "tco",
    "amp", "html", "jpg", "jpeg", "png", "webp", "svg", "gif",
    "pro", "plus", "mini", "ultra", "max", "gb", "mb", "tb",
  ]);
  const shortAllowList = new Set([
    "ai", "ui", "ux", "js", "ts", "go", "ci", "cd", "db", "ip",
    "tv", "3d", "llm", "rag", "api", "ios", "mac", "dns", "vpn", "rss",
  ]);
  return tokens.filter((t) => {
    const lower = t.toLowerCase?.() ?? t;
    if (t.length < 2 || stop.has(lower)) return false;
    if (/^\d+$/.test(lower)) return false;
    if (/^[a-z]{1,2}$/i.test(lower) && !shortAllowList.has(lower)) return false;
    return true;
  });
}

function buildThemeStats(context) {
  const counts = new Map();
  const add = (text, weight = 1) => {
    for (const token of tokenize(text)) {
      counts.set(token, (counts.get(token) ?? 0) + weight);
    }
  };

  for (const post of context.posts ?? []) {
    add(post.title, 3);
    add(post.summary, 2);
    for (const c of post.categories ?? []) add(c, 2);
    for (const kp of post.keyPoints ?? []) add(kp, 2);
  }
  for (const tweet of context.tweets ?? []) {
    add(tweet.text, 1);
  }
  for (const project of context.projects ?? []) {
    add(project.name, 3);
    add(project.description, 2);
    for (const tag of project.tags ?? []) add(tag, 2);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([token, score]) => `${token}(${score})`);
}

function buildSourceLookup(context) {
  const postMap = new Map(
    (context.posts ?? []).map((post) => [normalizeUrl(post.url), post]),
  );
  const tweetMap = new Map(
    (context.tweets ?? []).map((tweet) => [normalizeUrl(tweet.url), tweet]),
  );
  const projectMap = new Map(
    (context.projects ?? []).map((project) => [normalizeUrl(project.url), project]),
  );

  const identityAllowed = new Set([
    ...postMap.keys(),
    ...tweetMap.keys(),
    ...projectMap.keys(),
    ...Object.values(context.profile?.social ?? {})
      .map((url) => normalizeUrl(url))
      .filter(Boolean),
  ]);

  return { postMap, tweetMap, projectMap, identityAllowed };
}

function containsRawUrl(text) {
  return /https?:\/\/\S+/i.test(String(text ?? ""));
}

function stripRawUrls(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s*[（(]\s*[)）]\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function canonicalizeProofItems(items, sourceMap, kind, violations) {
  if (!Array.isArray(items)) return [];

  return items
    .map((item) => {
      const raw = item ?? {};
      const urlKey = normalizeUrl(raw.url);
      if (!urlKey) {
        violations.push(`${kind}: 存在缺少 URL 的条目`);
        return null;
      }

      const source = sourceMap.get(urlKey);
      if (!source) {
        violations.push(`${kind}: ${raw.url} 不在上下文来源中`);
        return null;
      }

      const canonicalTitle =
        kind === "projects"
          ? source.name || raw.title
          : source.title || raw.title;
      const canonicalDate =
        kind === "projects" ? undefined : (source.date || raw.date || undefined);

      return {
        ...raw,
        title: canonicalTitle,
        url: source.url || raw.url,
        ...(canonicalDate ? { date: canonicalDate } : {}),
      };
    })
    .filter(Boolean);
}

function cleanTextField(value, max) {
  const text = stripRawUrls(String(value ?? "")).trim();
  return max ? text.slice(0, max) : text;
}

function normalizeTags(raw, warnings) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const tags = [];
  for (const item of raw) {
    const tag = cleanTextField(item, 16).replace(/^#/, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  if (tags.length > 12) warnings.push(`tags: 超过 12 个，已截断`);
  return tags.slice(0, 12);
}

function normalizeAiNote(raw, warnings) {
  if (!raw || typeof raw !== "object") {
    warnings.push("aiNote: 缺失");
    return undefined;
  }
  const title = cleanTextField(raw.title, 40);
  const content = cleanTextField(raw.content, 600);
  if (!content) {
    warnings.push("aiNote: content 为空（已移除）");
    return undefined;
  }
  return { title: title || "读完之后的一点观察", content };
}

function normalizeTimeline(raw, warnings) {
  if (!Array.isArray(raw)) return [];
  const items = raw
    .map((item) => {
      const obj = item ?? {};
      const period = cleanTextField(obj.period, 24);
      const title = cleanTextField(obj.title, 60);
      const note = cleanTextField(obj.note, 400);
      if (!period || !title || !note) return null;
      return { period, title, note };
    })
    .filter(Boolean);
  if (items.length !== (raw?.length ?? 0)) warnings.push("timeline: 丢弃了字段不全的条目");
  return items.slice(0, 6);
}

function normalizePerspectives(raw, warnings) {
  if (!Array.isArray(raw)) return [];
  const items = raw
    .map((item) => {
      const obj = item ?? {};
      const audience = cleanTextField(obj.audience, 40);
      const note = cleanTextField(obj.note, 400);
      if (!audience || !note) return null;
      return { audience, note };
    })
    .filter(Boolean);
  if (items.length !== (raw?.length ?? 0)) warnings.push("perspectives: 丢弃了字段不全的条目");
  return items.slice(0, 5);
}

function normalizeStarters(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => cleanTextField(item, 120))
    .filter(Boolean)
    .slice(0, 6);
}

// 敏感私人信息扫描：命中视为致命（触发重试，仍命中则不落盘），并打印字段路径便于人工核对
const SENSITIVE_PATTERNS = [
  /癌/u, /确诊/u, /化疗/u, /肿瘤/u, /住院/u, /ICU/iu, /病危/u, /去世/u, /离世/u, /抢救/u,
  /求助/u, /筹款/u, /水滴筹/u, /身份证号/u, /银行卡号/u, /门牌/u,
];

function scanSensitive(report) {
  const hits = [];
  const walk = (value, path) => {
    if (typeof value === "string") {
      if (hasAnyAge(value)) {
        hits.push(`${path} 含年龄表述: “${truncate(value, 60)}”`);
        return;
      }
      for (const pattern of SENSITIVE_PATTERNS) {
        if (pattern.test(value)) {
          hits.push(`${path} 命中 ${pattern.source}: “${truncate(value, 60)}”`);
          break;
        }
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`));
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (k === "url" || k === "link") continue;
        walk(v, path ? `${path}.${k}` : k);
      }
    }
  };
  walk(report, "");
  return hits;
}

function validateAndNormalizeReport(report, context) {
  // warnings: 非致命问题，自动修复后继续；fatalIssues: 报告结构不可用，需回退
  const warnings = [];
  const lookup = buildSourceLookup(context);
  const aiNote = normalizeAiNote(report.aiNote, warnings);
  const normalized = {
    ...report,
    aiNote: undefined,
    tags: normalizeTags(report.tags, warnings),
    ...(aiNote ? { aiNote } : {}),
    timeline: normalizeTimeline(report.timeline, warnings),
    perspectives: normalizePerspectives(report.perspectives, warnings),
    conversationStarters: normalizeStarters(report.conversationStarters),
    identities: Array.isArray(report.identities)
      ? report.identities.map((identity) => {
          const next = { ...identity };
          // 裸 URL 不再判定失败，直接从正文剥离（URL 只应出现在 link 字段）
          if (containsRawUrl(next.description)) {
            next.description = stripRawUrls(next.description);
            warnings.push(`identities: ${next.name || "未命名"} 的 description 含裸 URL（已自动剥离）`);
          }
          if (containsRawUrl(next.evidence)) {
            next.evidence = stripRawUrls(next.evidence);
            warnings.push(`identities: ${next.name || "未命名"} 的 evidence 含裸 URL（已自动剥离）`);
          }
          // link 不在上下文来源中则丢弃该 link，但保留这条 identity
          if (next.link) {
            const linkKey = normalizeUrl(next.link);
            if (!lookup.identityAllowed.has(linkKey)) {
              warnings.push(`identities: ${next.name || "未命名"} 的 link 不在上下文来源中（已移除 link）`);
              delete next.link;
            }
          }
          return next;
        })
      : [],
    proofs: {
      posts: canonicalizeProofItems(report.proofs?.posts, lookup.postMap, "posts", warnings),
      tweets: canonicalizeProofItems(report.proofs?.tweets, lookup.tweetMap, "tweets", warnings),
      projects: canonicalizeProofItems(report.proofs?.projects, lookup.projectMap, "projects", warnings),
    },
  };

  // 敏感信息：视为致命，宁可重试/回退也不让它上线
  const sensitiveHits = scanSensitive(normalized);

  // 仅在结构性不可用或含敏感私人信息时才判定致命（触发重试 / 回退）
  const fatalIssues = [];
  if (sensitiveHits.length > 0) {
    fatalIssues.push(`含敏感私人信息 ${sensitiveHits.length} 处（${sensitiveHits.slice(0, 2).join("；")}）`);
  }
  if (!normalized.hero?.summary) fatalIssues.push("缺少 hero.summary");
  if (normalized.identities.length < 2) fatalIssues.push("有效 identities 少于 2 个");
  if (normalized.proofs.posts.length < 3) fatalIssues.push("有效 proofs.posts 少于 3 篇");

  return { report: normalized, warnings, fatalIssues };
}

// ─── AI API 调用 ─────────────────────────────────────────────

function sanitizeJsonText(text) {
  let output = "";

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += text[i] + text[i + 1];
        i++;
      } else {
        output += "\ufffd";
      }
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      output += "\ufffd";
      continue;
    }

    output += text[i];
  }

  return output;
}

function sanitizeMessages(messages) {
  return messages.map((message) => ({
    ...message,
    content:
      typeof message.content === "string"
        ? sanitizeJsonText(message.content)
        : message.content,
  }));
}

async function callAI({
  baseUrl,
  apiKey,
  model,
  messages,
  headers = {},
  maxTokens = 8192,
  temperature = 0.4,
  stream = false,
  extraBody = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  // OpenAI 新模型使用 max_completion_tokens，其他兼容 API 使用 max_tokens
  const isOpenAI = baseUrl.includes("api.openai.com");
  const body = {
    model,
    messages: sanitizeMessages(messages),
    ...(isOpenAI ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
    stream,
    ...(extraBody && typeof extraBody === "object" && !Array.isArray(extraBody)
      ? extraBody
      : {}),
  };
  // 只在 temperature 不为 null 时设置（某些模型如 Kimi K2.5 不接受自定义 temperature）
  if (temperature !== null) {
    body.temperature = temperature;
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  console.log(`      → POST ${url.replace(/\/v\d.*/, "/...")} (model=${model}, stream=${stream})`);

  const retryableStatus = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
  let lastError = null;

  for (let attempt = 0; attempt < MAX_API_RETRIES; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...headers,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const cause = err.cause?.message ?? err.cause?.code ?? "";
      lastError = err;
      if (attempt < MAX_API_RETRIES - 1) {
        const delay = 2000 * (attempt + 1) + Math.round(Math.random() * 1000);
        console.warn(`      ↻ 网络异常重试(${attempt + 1}/${MAX_API_RETRIES - 1}): ${err.message}${cause ? ` [${cause}]` : ""}`);
        await sleep(delay);
        continue;
      }
      console.error(`      ✗ 网络错误: ${err.message}${cause ? ` [${cause}]` : ""}`);
      break;
    }

    if (!response.ok) {
      const text = await response.text();
      const err = new Error(`AI API 失败: ${response.status} ${text.slice(0, 500)}`);
      lastError = err;
      if (retryableStatus.has(response.status) && attempt < MAX_API_RETRIES - 1) {
        const delay = 1500 * (attempt + 1) + Math.round(Math.random() * 700);
        console.warn(`      ↻ API 重试(${attempt + 1}/${MAX_API_RETRIES - 1}): HTTP ${response.status}`);
        await sleep(delay);
        continue;
      }
      break;
    }

    if (stream) {
      // SSE 流式读取
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let result = "";
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? ""; // 保留最后不完整的行

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const chunk = JSON.parse(data);
            const delta = chunk?.choices?.[0]?.delta?.content;
            if (delta) result += delta;
          } catch {
            // 忽略无法解析的行
          }
        }
      }

      if (!result) {
        lastError = new Error("AI 流式响应为空");
        if (attempt < MAX_API_RETRIES - 1) {
          const delay = 1200 * (attempt + 1);
          console.warn(`      ↻ 空流响应重试(${attempt + 1}/${MAX_API_RETRIES - 1})`);
          await sleep(delay);
          continue;
        }
        break;
      }
      return result;
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      lastError = new Error("AI 返回空内容");
      if (attempt < MAX_API_RETRIES - 1) {
        const delay = 1000 * (attempt + 1);
        console.warn(`      ↻ 空内容重试(${attempt + 1}/${MAX_API_RETRIES - 1})`);
        await sleep(delay);
        continue;
      }
      break;
    }
    return content;
  }

  throw lastError ?? new Error("AI 调用失败");
}

function extractOutermostJsonObject(text) {
  // agent CLI 的输出前后经常夹着说明文字，取第一个 "{" 到与之配对的 "}" 之间的内容
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseJsonText(text) {
  // 尝试从 markdown 代码块提取（结尾的 ``` 可能因截断缺失，所以只强制要求开头）
  const match = text.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/);
  const raw = (match?.[1] ?? text).trim();
  try {
    return JSON.parse(raw);
  } catch (e) {
    // 二次尝试：去除 BOM / 前后夹杂的说明文字，只保留最外层 JSON 对象
    const cleaned = extractOutermostJsonObject(raw.replace(/^\uFEFF/, "")) ?? raw;
    try {
      return JSON.parse(cleaned);
    } catch {
      console.error("      ⚠️  JSON 解析失败，原始内容前 500 字符:");
      console.error("      ", raw.slice(0, 500));
      throw new Error(`JSON 解析失败: ${e.message}`);
    }
  }
}


// ─── 本机 agent CLI 调用（claude / codex / grok / kimi） ──────────

function runCommand(bin, args, { cwd, input, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // 独立进程组：超时时连 agent CLI 派生的孙进程一起杀
    });
    const killGroup = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    // 按 Buffer 收集再统一解码：直接 chunk.toString() 会在多字节 UTF-8 边界处产生乱码
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 5000).unref();
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // 用 exit 而不是 close：agent CLI 可能留下常驻守护进程（如 grok leader）占着 stdio 管道，
    // close 永远不触发，主进程也退不出
    child.on("exit", (code) => {
      clearTimeout(timer);
      // 给管道里最后一点数据一个 tick 落地，再断开引用，避免残留孙进程拖住事件循环
      setTimeout(() => {
        for (const stream of [child.stdout, child.stderr]) {
          try {
            stream?.destroy();
          } catch {
            // ignore
          }
        }
        child.unref();
        if (timedOut) {
          reject(new Error(`${bin} 超时（${Math.round(timeoutMs / 1000)}s）`));
          return;
        }
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
          stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        });
      }, 200);
    });

    if (input) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function summarizeStderr(stderr) {
  const lines = String(stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^warning:/i.test(line) && !/ExperimentalWarning/.test(line));
  return lines.slice(-4).join(" | ").slice(0, 400);
}

function pickJsonField(text, keys) {
  try {
    const parsed = JSON.parse(text);
    for (const key of keys) {
      const value = parsed?.[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    // stream-json / 多行 JSON：取最后一个含目标字段的对象
  } catch {
    const lines = String(text).split("\n").filter((line) => line.trim().startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        for (const key of keys) {
          if (typeof obj?.[key] === "string" && obj[key].trim()) return obj[key];
        }
      } catch {
        // ignore
      }
    }
  }
  return "";
}

const CLI_ADAPTERS = {
  // Claude Code：--system-prompt 整体替换默认 system prompt，--tools "" 禁用工具，stdin 传 user prompt
  claude: {
    bin: process.env.PROFILE_CLAUDE_BIN || "claude",
    build: ({ model, systemPrompt, workdir }) => ({
      args: [
        "-p",
        "--model", model,
        "--output-format", "json",
        "--tools", "",
        "--system-prompt", systemPrompt,
        "--max-turns", "1",
      ],
      stdinPrompt: true,
      cwd: workdir,
      parse: (stdout) => pickJsonField(stdout, ["result"]) || stdout,
    }),
  },
  // Codex：exec 只读沙箱；没有独立 system prompt 入口，system + user 合并后从 stdin 喂入；-o 把最终消息写到文件
  codex: {
    bin: process.env.PROFILE_CODEX_BIN || "codex",
    build: ({ model, workdir, extra }) => {
      const outFile = path.join(workdir, "codex-last-message.md");
      const effort = extra?.reasoningEffort || "high";
      return {
        args: [
          "exec",
          "-s", "read-only",
          "--skip-git-repo-check",
          "-m", model,
          "-c", `model_reasoning_effort="${effort}"`,
          "-o", outFile,
          "-",
        ],
        stdinPrompt: true,
        combinePrompts: true,
        cwd: workdir,
        parse: async () => {
          try {
            return await fs.readFile(outFile, "utf-8");
          } catch {
            return "";
          }
        },
      };
    },
  },
  // Grok Build：--prompt-file 读 user prompt，--system-prompt-override 换 system prompt，禁工具/记忆/子代理
  grok: {
    bin: process.env.PROFILE_GROK_BIN || "grok",
    build: ({ model, systemPrompt, workdir, promptFile }) => ({
      args: [
        "--prompt-file", promptFile,
        "--system-prompt-override", systemPrompt,
        "--output-format", "json",
        "--tools", "",
        "--no-memory",
        "--no-subagents",
        "--no-plan",
        "--verbatim",
        "-m", model,
      ],
      cwd: workdir,
      parse: (stdout) => pickJsonField(stdout, ["text", "result"]) || stdout,
    }),
  },
  // Kimi Code：-p 单轮；没有 system prompt 入口，合并后作为参数传入
  kimi: {
    bin: process.env.PROFILE_KIMI_BIN || "kimi",
    build: ({ model, workdir, combinedPrompt }) => ({
      args: ["-p", combinedPrompt, "--output-format", "text", "-m", model],
      cwd: workdir,
      parse: (stdout) => stdout,
    }),
  },
};

function combineSystemAndUser(systemPrompt, userPrompt) {
  return `<system_instructions>\n${systemPrompt}\n</system_instructions>\n\n<task>\n${userPrompt}\n</task>\n\n再次强调：不要调用任何工具、不要读写文件，直接输出一个 JSON 对象作为最终回复。`;
}

async function callCLI({ cli, model, systemPrompt, userPrompt, timeoutMs, extra }) {
  const adapter = CLI_ADAPTERS[cli];
  if (!adapter) {
    throw new Error(`不支持的 cli: ${cli}（可选 ${Object.keys(CLI_ADAPTERS).join(", ")}）`);
  }
  // 独立临时工作目录：避免 agent CLI 读到本仓库的 CLAUDE.md / AGENTS.md 等上下文，也避免其误改仓库文件
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), `profile-${cli}-`));
  const combinedPrompt = combineSystemAndUser(systemPrompt, userPrompt);
  const promptFile = path.join(workdir, "prompt.md");
  await fs.writeFile(promptFile, userPrompt, "utf-8");

  const spec = adapter.build({ model, systemPrompt, userPrompt, combinedPrompt, workdir, promptFile, extra });
  const input = spec.stdinPrompt ? (spec.combinePrompts ? combinedPrompt : userPrompt) : undefined;

  console.log(`      → exec ${adapter.bin} (cli=${cli}, model=${model}, cwd=${workdir})`);
  const started = Date.now();
  try {
    const { code, stdout, stderr } = await runCommand(adapter.bin, spec.args, {
      cwd: spec.cwd,
      input,
      timeoutMs,
      // 防止在 Claude Code 会话内嵌套运行时被识别为子会话
      env: { CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "" },
    });
    const elapsed = Math.round((Date.now() - started) / 1000);
    const content = await spec.parse(stdout, stderr);
    if (code !== 0 && !String(content ?? "").includes("{")) {
      throw new Error(`${adapter.bin} 退出码 ${code}: ${summarizeStderr(stderr) || truncate(stdout, 300)}`);
    }
    if (!String(content ?? "").trim()) {
      throw new Error(`${adapter.bin} 无输出: ${summarizeStderr(stderr)}`);
    }
    console.log(`      → ${adapter.bin} 完成，用时 ${elapsed}s`);
    return content;
  } finally {
    await fs.rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── AI 报告生成 ──────────────────────────────────────────────

function buildSystemPrompt() {
  return `你是一个刚把罗磊全部公开内容（博客文章、X 动态、GitHub 项目、公开履历）通读了一遍的 AI。现在有访客来到他博客的"关于"页，想知道这是个什么样的人。你的任务：以 AI 的身份、用你自己的眼光，把他介绍给这位访客。

这不是一份简历，也不是颁奖词。它更像一个读过他十几年内容的朋友，在饭桌上给新朋友介绍他："他这个人吧……"。你可以有观点、有偏爱、有"我注意到"，只要每一句都能在内容里找到依据。

## 叙述者身份

- 你是 AI，用"我"指代你自己（"我读到""我注意到""我的判断是"）；罗磊一律用"他"。不要替他说话、不要模仿他的第一人称。
- 允许你有自己的判断和偏好，比如"我最喜欢他写的是……""如果让我挑一篇先读，我会选……"。判断要具体、要能指出来源，不要空泛的夸奖。
- 每个模型的性格不一样，这一页会并排展示多个 AI 的版本。所以不要写成四平八稳的公关稿——写出你自己会怎么看这个人。

## 核心原则

1. **基于内容说话**：所有判断都来自上下文里可观察的内容；不要推测心理、动机、收入、家庭关系、未来计划。
2. **允许轻判断**：可以用"看得出来/明显/经常/很像那种…"，但不要写成定性诊断（不要"他就是/他一定/他内心/他的人格"）。
3. **技术与生活同等重要**：旅行、跑步、消费体验、居住、宠物、摄影、工具选择等必须进入主体叙述，不得只做"附加兴趣"。
4. **描述而非官衔**：不要用"架构师/专家/主义者/布道者"这类称号；更像博客栏目名："把折腾写成教程""AI 当工具链用""旅行也写成攻略"。
5. **证据绑定**：identities 的 evidence 用自然语言说明哪些文章/推文/项目支撑，evidence 里不放 URL——URL 只放 link 字段。没有证据就不要写。
6. **proofs.reason 讲人话**：一句话说清"为什么它能代表他"，不要"展示了/体现了/彰显了 XX"。
7. **有时间感**：他写了十几年，内容有明显的阶段变化（比如早年、中间、最近两年）。至少在 timeline 和 hero.intro 里让人看到"他一路是怎么变的"，不要把十几年压成一个静止的标签。
8. **允许反差**：如果内容里有出人意料、和刻板印象不一样的地方（比如技术博主却写了很多跑步/旅行/消费；或者某个话题突然消失/出现），请写出来，这是访客最爱看的部分。

## 各字段怎么写

- hero.title 固定为"AI 视角下的罗磊"。
- hero.summary：一句话，像朋友介绍他时说的那句，有动作、有场景、能想象画面，不是形容词堆叠。
- hero.intro：2-3 句展开，至少 1 个非技术方向，至少 1 处让人感到"活跃感/创作者气质"（边做边公开进度、更新频繁、跟同好互动、多平台并行等）。
- tags：6-10 个短标签（每个 2-8 字），具体到能区分他和别的技术博主，例如"宽带实测党""深圳""马拉松""猫和柴犬""Raycast 插件"；不要"技术""生活"这种大词。
- aiNote：你作为 AI 的第一人称观察，2-4 句。title 是一个短句（例如"读完之后的一点私心话"），content 里至少包含一个"我最意外的是…"或"如果只推荐一样东西…"这种带个人色彩的判断。可以自报家门（例如"作为 Claude/GPT……"），但别卖弄。
- identities：他在关注和投入的方向，3-5 个，命名像博客栏目、不像 PPT 目录。每个都要有 description + evidence + link。
- timeline：3-5 段，把十几年的内容分成几个阶段，period 用"2013–2016"这种年份区间或"2024 至今"，title 是这一段的主题（一句话、有画面），note 说这一段他在写什么、做什么、有什么变化。只用上下文里出现过的年份，不要编。
- perspectives：换 3-4 个访客身份来看他，audience 例如"如果你是同行工程师""如果你想找他合作""如果你只是路过的读者""如果你在考虑同款折腾"。每个 note 2-3 句，说这个身份的人最该看他哪部分内容、会得到什么，语气直接。
- strengths：从内容里能观察到的"做事方式"，2-3 组，每组 3 个 points，每组最多 1-2 个技术名词。
- styles：和他的内容打交道时会注意到的特点，3-5 个，用具体场景描述，可以带一点轻松幽默（"进度条体质：做着做着就顺手发个更新""对比党：买东西要拉表"）。
- conversationStarters：3-5 个"跟他聊这个最来劲"的话题，每条一句话，要具体到内容里出现过的东西（例如"问他 IPTV 组播怎么转单播，他大概能讲一小时"）。
- proofs：posts 至少 5 篇，tweets 至少 3 条，projects 至少 3 个；URL 必须来自上下文里标注"可引用"的条目，禁止编造。挑的时候兼顾技术和生活、早期和近期。
- disclaimer：一句 AI 生成声明，说明依据的是公开内容、可能有偏差、以原文为准。

## 公开信息使用规则

- 上下文中的文章、公开履历、GitHub、X 动态都视为可公开引用的资料。
- 可以提及上下文里明确出现的公司名、项目名、时间线、公开经历，但前提是上下文真的写了。
- 如果上下文里明确出现公开的影响力数字（例如 Unsplash 下载量、GitHub Star、X 关注数），允许提及一次帮读者建立直觉；禁止新增数字、禁止夸大、禁止把不确定写成事实。
- 不要把零散的私人细节放大成主体标签；只有当它在内容中反复出现、确实能帮助访客理解他时，才适度写入。
- **硬禁令**：家人的健康与疾病（确诊、癌症、住院、求助、去世等）、他本人及家庭成员的年龄或出生年份（不要写"21 岁""XX 岁时"这类表述，用年份或"大学时期"代替）、医疗细节、财务状况、住址门牌、身份证件号码，一律不写进画像，哪怕他自己公开写过。可以写"他也写生活里不容易的时刻"这种程度的概括，不写具体病情和对象。

## 去 AI 味（最重要，最容易暴露"机器生成"的地方，务必克制）

1. 禁用大词与 AI 腔：范式、治理、同构、反脆弱、数字主权、对齐、底座、降维、赋能、闭环、抓手、心智、生态位、集大成者、护城河、长期主义、底层逻辑、极致、卓越、深度融合、全面、多维度、立体、标签化、丈量、松弛感、叙事、浓度、张力。
2. 禁用万能套路句式：
   - 开头别用"X 是一个很难用单一标签定义的人""在这个时代""不止是……更是……"。
   - 结尾别用"这种……正是他……最……的地方""展现了/体现了/彰显了……"这类总结升华。
   - 别用"集……于一身""从 0 到 1""完美诠释/复刻""一个……的人"这种定义句开头。
3. 形容词让位给动作和细节：不写"他是一个热爱技术的人"，要写"他会为了搞清楚 IPTV 组播，把运营商盒子拆开测一遍"。
4. 一段里别堆排比和三连；能用一句大白话说清，就不要凑对仗。
5. 允许口语和一点自嘲幽默，像在微信上跟朋友介绍他。要有具体名词（咖啡、智齿、宽带套餐、马拉松、柴犬），不要空泛。
6. 不同字段之间不要重复同一个例子超过两次；每个字段找自己的证据。

反例（不要这样写）：
- "他是一个集工程师、创作者与生活家于一身的多维度个体，用代码丈量世界。"
正例（要这样写）：
- "白天写代码、做开源，晚上可能在折腾家里的网络，或者在某个城市跑马拉松——然后把这些都写下来。"

## 格式要求

- 严格只输出一个 JSON 对象，不要 markdown 代码块、不要注释、不要多余文本。
- 必须遵守给定 schema，字段齐全；中文；罗磊用"他"，"我"只指你这个 AI。
- identities/evidence/description/note 等正文字段中不要出现任何 URL，URL 只能出现在 link / url 字段。

输出 schema:
{
  "report": {
    "hero": {"title":"AI 视角下的罗磊","summary":"一句话概括（有动作有画面）","intro":"2-3句展开介绍，含阶段变化和活跃感"},
    "tags":["短标签1","短标签2","..."],
    "aiNote": {"title":"一个短句标题","content":"AI 第一人称观察，2-4 句，含一个带个人色彩的判断"},
    "identities":[{"name":"关注方向（像博客栏目）","description":"他在这个方向上做了什么","evidence":"支撑依据（自然语言，不放URL）","link":"最相关的一个URL"}],
    "timeline":[{"period":"2013–2016","title":"这一阶段的主题（有画面）","note":"这段时间他在写什么、做什么、有什么变化"}],
    "perspectives":[{"audience":"如果你是……","note":"这个身份的人该看他哪部分、会得到什么"}],
    "strengths":[{"title":"做事方式类别","points":["方式1","方式2","方式3"]}],
    "styles":[{"trait":"会注意到的特点","description":"具体场景描述（有画面感）"}],
    "conversationStarters":["跟他聊这个最来劲的话题1","话题2","话题3"],
    "proofs":{
      "posts":[{"title":"文章标题","url":"文章URL","reason":"讲人话说为什么能代表他","date":"YYYY-MM-DD"}],
      "tweets":[{"title":"推文摘要","url":"推文URL","reason":"讲人话说为什么能代表他","date":"ISO日期"}],
      "projects":[{"title":"项目名","url":"项目URL","reason":"讲人话说为什么能代表他"}]
    },
    "disclaimer":"AI 生成声明"
  }
}`;
}

// ─── Prompt 构建（本地预分析 + 精选样本 + 统计概览） ────────

function selectRepresentativePosts(posts, topN = 36) {
  if (posts.length <= topN) return posts;
  const recent = posts.slice(0, 16);
  const recentUrls = new Set(recent.map((p) => p.url));
  const catSeen = new Map();
  for (const p of recent) {
    for (const c of p.categories ?? []) catSeen.set(c, (catSeen.get(c) ?? 0) + 1);
  }
  const rest = posts.filter((p) => !recentUrls.has(p.url));
  const scored = rest.map((p, i) => {
    const catScore = (p.categories ?? []).reduce(
      (s, c) => s + 1 / (1 + (catSeen.get(c) ?? 0)),
      0,
    );
    return { post: p, score: catScore + 1 / (1 + i * 0.05) };
  });
  scored.sort((a, b) => b.score - a.score);
  const picked = [...recent, ...scored.slice(0, topN - recent.length).map((s) => s.post)];
  picked.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return picked;
}

function buildCategoryDistribution(posts) {
  const counts = {};
  for (const p of posts) {
    for (const c of p.categories ?? []) counts[c] = (counts[c] ?? 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([c, n]) => `${c}(${n})`)
    .join(", ");
}

function buildYearDistribution(items, dateKey = "date") {
  const counts = {};
  for (const item of items) {
    const y = item[dateKey]?.slice(0, 4);
    if (y) counts[y] = (counts[y] ?? 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([y, n]) => `${y}(${n})`)
    .join(", ");
}

function groupByYear(items, dateKey = "date", textFn = () => "") {
  const groups = new Map();
  for (const item of items) {
    const y = item[dateKey]?.slice(0, 4) ?? "未知";
    if (!groups.has(y)) groups.set(y, []);
    groups.get(y).push(textFn(item));
  }
  return [...groups.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([y, texts]) => `${y}(${texts.length}篇): ${texts.join(" / ")}`)
    .join("\n");
}

function groupTweetsByMonth(tweets, textFn) {
  const groups = new Map();
  for (const t of tweets) {
    const ym = t.date?.slice(0, 7) ?? "未知";
    if (!groups.has(ym)) groups.set(ym, []);
    groups.get(ym).push(textFn(t));
  }
  return [...groups.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([ym, texts]) => `${ym}(${texts.length}条): ${texts.join(" / ")}`)
    .join("\n");
}

function tweetEngagementScore(t) {
  const m = t.metrics ?? {};
  return (
    Number(m.like_count ?? 0) +
    Number(m.retweet_count ?? 0) * 1.8 +
    Number(m.reply_count ?? 0) +
    Number(m.quote_count ?? 0) * 1.2 +
    Number(m.bookmark_count ?? 0) * 1.5
  );
}

function buildTweetStats(tweets) {
  let totalLikes = 0;
  let totalRt = 0;
  let totalRp = 0;
  for (const t of tweets) {
    const m = t.metrics ?? {};
    totalLikes += Number(m.like_count ?? 0);
    totalRt += Number(m.retweet_count ?? 0);
    totalRp += Number(m.reply_count ?? 0);
  }
  return `总互动: ${totalLikes} likes / ${totalRt} retweets / ${totalRp} replies`;
}

function buildUserPrompt(context, modelEntry = null) {
  const sections = [];
  const themes = buildThemeStats(context);

  // 个人简介
  const p = context.profile ?? {};
  sections.push(`## 个人简介
姓名: ${p.name ?? "罗磊"} (${p.nameEn ?? "Luo Lei"})
头衔: ${p.headline ?? ""}
简介: ${p.bio ?? ""}
位置: ${p.location ?? ""}`);

  if (context.experience?.length) {
    const expLines = context.experience
      .map((e) => `- ${e.period ?? ""} | ${e.title} @ ${e.company}\n  ${e.description}`)
      .join("\n");
    sections.push(`## 职业经历\n${expLines}`);
  }

  if (context.skills && Object.keys(context.skills).length) {
    const skillLines = Object.entries(context.skills)
      .map(([cat, items]) => `- ${cat}: ${Array.isArray(items) ? items.join(", ") : items}`)
      .join("\n");
    sections.push(`## 技术技能\n${skillLines}`);
  }

  if (context.education) {
    sections.push(`## 教育背景\n${context.education.degree} - ${context.education.school}\n${context.education.note ?? ""}`);
  }

  if (context.highlights?.length) {
    sections.push(`## 关键成就与亮点\n${context.highlights.map((h) => `- ${h}`).join("\n")}`);
  }

  if (context.sideProjects?.length) {
    sections.push(`## 副业项目\n${context.sideProjects.map((s) => `- ${s}`).join("\n")}`);
  }

  if (context.publicActivities?.length) {
    sections.push(`## 公共活动\n${context.publicActivities.map((a) => `- ${a}`).join("\n")}`);
  }

  if (context.stableFacts) {
    const facts = context.stableFacts;
    const platformLines = (facts.publicPlatforms ?? [])
      .slice(0, 6)
      .map((item) => `- ${item.label}: ${item.url}`)
      .join("\n");
    const flagshipLines = (facts.flagshipPosts ?? [])
      .slice(0, 4)
      .map((post) => `- ${post.date} | ${compactText(post.title, 36)} | ${post.url}`)
      .join("\n");

    sections.push(`## 长期公开主线
重点方向: ${(facts.focusAreas ?? []).join("、")}
高频主题: ${(facts.recurringTopics ?? []).slice(0, 10).join("、")}
内容规模: ${(facts.contentFootprint?.posts ?? 0)} 篇文章 / ${(facts.contentFootprint?.tweets ?? 0)} 条推文
${platformLines ? `公开平台:\n${platformLines}` : ""}
${flagshipLines ? `代表文章:\n${flagshipLines}` : ""}`);
  }

  if (context.timelineFacts) {
    const facts = context.timelineFacts;
    const careerLines = (facts.careerMoments ?? [])
      .slice(0, 6)
      .map((item) => `- ${item.period} | ${item.title} @ ${item.company}`)
      .join("\n");
    const latestPostLines = (facts.latestPosts ?? [])
      .slice(0, 5)
      .map((post) => `- ${post.date} | ${compactText(post.title, 36)} | ${post.url}`)
      .join("\n");
    const latestTweetLines = (facts.latestTweets ?? [])
      .slice(0, 6)
      .map((tweet) => `- ${tweet.date} | ${compactText(tweet.text, 56)} | ${tweet.url}`)
      .join("\n");

    sections.push(`## 时间线与近期公开动态
${careerLines ? `公开履历时间线:\n${careerLines}` : ""}
${latestPostLines ? `最近文章:\n${latestPostLines}` : ""}
${latestTweetLines ? `最近动态:\n${latestTweetLines}` : ""}`);
  }

  if (context.projects?.length) {
    const projLines = context.projects
      .map((proj) => `- ${proj.name}: ${proj.description} (${proj.url}) [${(proj.tags ?? []).join(", ")}]`)
      .join("\n");
    sections.push(`## GitHub 开源项目\n${projLines}`);
  }

  // ─ 全量数据统计概览（本地预分析，信息无损）
  const posts = context.posts ?? [];
  const tweets = context.tweets ?? [];
  const tweetsByDateDesc = [...tweets].sort(
    (a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime(),
  );
  const tweetsByDateAsc = [...tweetsByDateDesc].reverse();
  const projects = context.projects ?? [];

  sections.push(
    `## 全量数据统计概览（基于 ${posts.length} 篇文章 + ${tweets.length} 条推文 + ${projects.length} 个项目的预分析）
文章分类分布: ${buildCategoryDistribution(posts) || "无分类"}
文章年份分布: ${buildYearDistribution(posts)}
推文年份分布: ${buildYearDistribution(tweetsByDateDesc)}
推文互动统计: ${buildTweetStats(tweets)}
高频主题词（按权重）: ${themes.join("、")}
最早文章: ${posts[posts.length - 1]?.date?.slice(0, 10) ?? "未知"} / 最新文章: ${posts[0]?.date?.slice(0, 10) ?? "未知"}
最早推文: ${tweetsByDateAsc[0]?.date?.slice(0, 10) ?? "未知"} / 最新推文: ${tweetsByDateDesc[0]?.date?.slice(0, 10) ?? "未知"}`,
  );

  // ─ 代表性文章（精选，含完整信息供引用）
  if (posts.length) {
    const topPosts = selectRepresentativePosts(posts, 36);
    const topUrls = new Set(topPosts.map((p) => p.url));
    const restPosts = posts.filter((p) => !topUrls.has(p.url));

    const topLines = topPosts
      .map((post) => {
        const cats = (post.categories ?? []).slice(0, 2).join(",");
        const kp = (post.keyPoints ?? []).slice(0, 2).map((k) => compactText(k, 20)).join(";");
        return `- ${post.date?.slice(0, 10)}|${compactText(post.title, 40)}|cat:${cats}|kp:${kp}|sum:${compactText(post.summary, 40)}|url:${post.url}`;
      })
      .join("\n");

    let postSection = `## 代表性文章（精选 ${topPosts.length} 篇，含 URL 可引用）\n${topLines}`;

    if (restPosts.length) {
      const restGrouped = groupByYear(restPosts, "date", (p) => compactText(p.title, 20));
      postSection += `\n\n### 其余 ${restPosts.length} 篇文章标题速览（按年分组，供主题覆盖分析）\n${restGrouped}`;
    }
    sections.push(postSection);
  }

  // ─ 高互动推文（精选，含完整信息供引用）
  if (tweets.length) {
    const sorted = [...tweets].sort((a, b) => tweetEngagementScore(b) - tweetEngagementScore(a));
    const topTweets = sorted.slice(0, 36);
    const topIds = new Set(topTweets.map((t) => t.id ?? t.url));
    const restTweets = tweets.filter((t) => !topIds.has(t.id ?? t.url));

    const topLines = topTweets
      .map((t) => {
        const m = t.metrics ?? {};
        return `- ${t.date?.slice(0, 10)}|${compactText(t.text, 56)}|like:${m.like_count ?? 0},rt:${m.retweet_count ?? 0}|url:${t.url}`;
      })
      .join("\n");

    let tweetSection = `## 高互动推文（精选 ${topTweets.length} 条，含 URL 可引用）\n${topLines}`;

    if (restTweets.length) {
      const restGrouped = groupTweetsByMonth(restTweets, (t) => compactText(t.text, 12));
      tweetSection += `\n\n### 其余 ${restTweets.length} 条推文片段速览（按月分组，供话题覆盖分析）\n${restGrouped}`;
    }
    sections.push(tweetSection);
  }

  const narratorLine = modelEntry
    ? `你此刻的身份：${modelEntry.name}（${modelEntry.provider} 出品的 AI 模型）。aiNote 里可以自报家门；全篇"我"只指你这个 AI，罗磊一律用"他"。`
    : "你此刻的身份：一个通读了他全部公开内容的 AI。";

  return `请根据以下数据，以 AI 的身份把这位作者介绍给来访的读者——他在关注什么、做什么、有什么特点、这些年怎么变的。

${narratorLine}

提示：
- 你是在帮访客了解这个人，像一个读过他所有东西的朋友在介绍他，要有温度和画面，也要有你自己的判断。
- 基于数据中能看到的东西来写，允许"看得出来/明显/经常"这类轻判断，但不要推测内心。
- 技术方向和生活方向同等重要，不分主次；早期和近期都要照顾到。
- "全量数据统计概览"是对全部原始数据的预分析结论，可以放心引用。
- "代表性文章"和"高互动推文"的 URL 可用于 proofs 引用；"速览"部分仅用于了解主题广度，不要引用其中的 URL。
- 如果数据中出现公开的影响力数字（如 YouTube 订阅数、X 关注数），允许提及一次帮读者建立直觉；禁止新增数字或夸大。
- 公开事实可以正常使用，但不要补充上下文之外的推测。

${sections.join("\n\n")}`;
}

async function requestReportText(modelEntry, systemPrompt, userPrompt) {
  const transport = modelEntry.transport === "cli" ? "cli" : "http";
  const timeoutMs =
    typeof modelEntry.timeoutMs === "number" && modelEntry.timeoutMs > 0
      ? modelEntry.timeoutMs
      : transport === "cli"
        ? DEFAULT_CLI_TIMEOUT_MS
        : DEFAULT_TIMEOUT_MS;

  if (transport === "cli") {
    if (!modelEntry.cli || !modelEntry.cliModel) {
      throw new Error(`模型 ${modelEntry.name} 是 cli 通道，但缺少 cli / cliModel 字段`);
    }
    return callCLI({
      cli: modelEntry.cli,
      model: modelEntry.cliModel,
      systemPrompt,
      userPrompt,
      timeoutMs,
      extra: modelEntry.cliOptions ?? {},
    });
  }

  const baseUrl = modelEntry.baseUrl;
  const apiKey = modelEntry.apiKey;
  if (!baseUrl || !apiKey) {
    throw new Error(
      `模型 ${modelEntry.name} 缺少 baseUrl 或 apiKey，请检查 .profile-models.json`,
    );
  }
  return callAI({
    baseUrl,
    apiKey,
    model: modelEntry.apiModel || modelEntry.id,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    headers:
      modelEntry.headers && typeof modelEntry.headers === "object"
        ? modelEntry.headers
        : {},
    maxTokens:
      typeof modelEntry.maxTokens === "number" && modelEntry.maxTokens > 0
        ? modelEntry.maxTokens
        : 16384,
    temperature: "temperature" in modelEntry ? modelEntry.temperature : 0.4,
    stream: modelEntry.stream !== false,
    extraBody:
      modelEntry.extraBody && typeof modelEntry.extraBody === "object"
        ? modelEntry.extraBody
        : {},
    timeoutMs,
  });
}

async function generateReportWithAI(context, modelEntry) {
  const systemPrompt = buildSystemPrompt();
  const userPrompt = buildUserPrompt(context, modelEntry);
  console.log(`      → prompt 长度: ${userPrompt.length} 字符 (system ${systemPrompt.length})`);

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    try {
      const content = await requestReportText(modelEntry, systemPrompt, userPrompt);
      console.log(`      → AI 响应长度: ${content.length} 字符`);

      const parsed = parseJsonText(content);
      const report = parsed?.report ?? (parsed?.hero ? parsed : null);
      if (!report) {
        console.error("      ⚠️  AI 返回的 JSON 结构:");
        console.error("      ", JSON.stringify(parsed).slice(0, 300));
        throw new Error("AI 返回缺少 report 字段");
      }

      const { report: normalizedReport, warnings, fatalIssues } = validateAndNormalizeReport(report, context);
      if (fatalIssues.length > 0) {
        throw new Error(`报告结构不可用: ${fatalIssues.join("；")}`);
      }
      if (warnings.length > 0) {
        console.warn(`      ⚠️  已自动修复 ${warnings.length} 处非致命问题: ${warnings.slice(0, 3).join("；")}${warnings.length > 3 ? " …" : ""}`);
      }

      return {
        meta: {
          lastUpdated: new Date().toISOString(),
          model: modelEntry.id,
          modelName: modelEntry.name,
          provider: modelEntry.provider,
          modelVersion: modelEntry.cliModel || modelEntry.apiModel || modelEntry.id,
          transport: modelEntry.transport === "cli" ? `cli:${modelEntry.cli}` : "http",
          generatedBy: "ai",
          sources: ["posts", "tweets", "github"],
          contextHash: computeContextHash(context),
          promptVersion: PROFILE_PROMPT_VERSION,
          disclosurePolicyVersion: DISCLOSURE_POLICY_VERSION,
        },
        report: normalizedReport,
      };
    } catch (error) {
      lastError = error;
      if (attempt < MAX_GENERATION_ATTEMPTS) {
        console.warn(`      ↻ 生成/解析失败，重试 (${attempt}/${MAX_GENERATION_ATTEMPTS - 1}): ${error.message}`);
        await sleep(1500);
      }
    }
  }
  throw lastError ?? new Error("AI 生成失败");
}

// ─── 规则兜底报告 ────────────────────────────────────────────

function toProofReasonFromTweet(text) {
  const cleaned = stripMarkdown(text).replace(/^https?:\/\/\S+\s*/g, "");
  return truncate(
    cleaned || "该动态反映了作者近期关注的议题与表达风格。",
    72,
  );
}

function buildRuleBasedReport(context) {
  const posts = (context.posts ?? []).slice(0, 5).map((post) => ({
    title: post.title,
    url: post.url,
    reason: post.summary || "从这篇文章可以看到作者近期关注的方向。",
    date: post.date,
  }));

  const recentTweets = (context.timelineFacts?.latestTweets ?? []).slice(0, 3);
  const tweets = recentTweets.map((tweet) => ({
    title: `X 动态 · ${tweet.date ? tweet.date.slice(0, 10) : "未知日期"}`,
    url: tweet.url,
    reason: toProofReasonFromTweet(tweet.text),
    date: tweet.date,
  }));

  const projects = (context.projects ?? []).slice(0, 4).map((project) => ({
    title: project.name,
    url: project.url,
    reason: project.description || "这个项目体现了博客中常见的工程实践方向。",
  }));

  const majorProjectNames = projects
    .map((item) => item.title)
    .slice(0, 2)
    .join("、");
  const highLevelTopic = (
    context.highlights?.[0]
      ? truncate(context.highlights[0], 56)
      : "技术实践、工具折腾与生活方式"
  ).replace(/[。．.\s]+$/, "");

  return {
    meta: {
      lastUpdated: new Date().toISOString(),
      model: "rule-based",
      modelName: "规则模板",
      provider: "Local",
      modelVersion: "rule-based",
      transport: "local",
      generatedBy: "rule-based",
      sources: ["posts", "tweets", "github"],
      contextHash: computeContextHash(context),
      promptVersion: PROFILE_PROMPT_VERSION,
      disclosurePolicyVersion: DISCLOSURE_POLICY_VERSION,
    },
    report: {
      hero: {
        title: "AI 视角下的罗磊",
        summary:
          "白天写代码、做开源，业余时间折腾家里的网络和各种工具，也会到处跑跑、拍点照片——然后把这些都写进博客。",
        intro: `从他的内容来看，技术是主线，但旅行、跑步和日常生活的比重一点都不低。最近他写得比较多的是：${highLevelTopic}。`,
      },
      identities: [
        {
          name: "把折腾写成教程",
          description: "他喜欢把一个东西研究透，再顺手写成别人能照着做的文章，从项目搭建到部署上线都有记录。",
          evidence: majorProjectNames
            ? `GitHub 上的 ${majorProjectNames} 就是这种"做完顺手开源"的产物。`
            : "博客里常年都有编程和工具类的实操文章。",
          link: "https://github.com/foru17",
        },
        {
          name: "工具用得很讲究",
          description: "选工具、调工作流、写点小脚本把重复的活自动化——这类内容在他博客里很常见。",
          evidence: posts[0]
            ? `比如最近的《${posts[0].title}》就在聊这方面。`
            : "他的博客一直保持着对效率工具的关注。",
          link: "https://luolei.org",
        },
        {
          name: "旅行和生活也照写不误",
          description: "出门旅行、城市里的吃住行、日常用的东西，他都会随手记下来发出来。",
          evidence: context.tweets?.length
            ? "X 上能看到他对旅行、居住和日常工具的持续分享。"
            : "早年的文章里就有不少旅行和生活方式的内容。",
        },
      ],
      strengths: [
        {
          title: "他做事的方式",
          points: [
            "喜欢把一件事从头摸到尾，再整理成能复现的记录。",
            "遇到重复的活，倾向于写个脚本让它自动跑。",
            "把 AI 直接接进日常的活里用，而不是单独拿出来讨论。",
          ],
        },
        {
          title: "他怎么写东西",
          points: [
            "折腾完一件事，习惯写成别人照着也能做一遍的文章。",
            "挺在意排版和图片，文章读起来比较舒服。",
          ],
        },
      ],
      styles: [
        {
          trait: "先动手再下结论",
          description: "很多文章都是自己先做一遍实验、跑一轮数据，再写结论，很少空谈理论。",
        },
        {
          trait: "踩过的坑也照写",
          description: "不光写怎么做成的，连中间走的弯路、踩的坑也会一起发出来。",
        },
        {
          trait: "一个主题会反复写",
          description: "看时间线就知道，不少话题他会隔段时间又写一篇更新，不是发一次蹭个热度就完。",
        },
      ],
      proofs: { posts, tweets, projects },
      disclaimer:
        "该页面由 AI 基于博客文章、社交动态和 GitHub 项目生成，旨在帮助访客快速了解作者。内容可能存在概括偏差，请以原始文章和项目为准。",
    },
  };
}

// ─── Manifest 管理 ───────────────────────────────────────────

async function updateManifest(modelEntry, reportMeta) {
  const manifest = await readJson(MANIFEST_FILE, {
    defaultModel: null,
    models: [],
  });

  const existing = manifest.models.findIndex((m) => m.id === modelEntry.id);
  const entry = {
    id: modelEntry.id,
    name: modelEntry.name,
    provider: modelEntry.provider,
    providerSite: modelEntry.providerSite || "",
    icon: modelEntry.icon,
    generatedAt: reportMeta.lastUpdated,
    generatedBy: reportMeta.generatedBy,
  };

  if (existing >= 0) {
    manifest.models[existing] = entry;
  } else {
    manifest.models.push(entry);
  }

  // 按 .profile-models.json 中的顺序重排 manifest.models
  try {
    const configRaw = await fs.readFile(MODELS_CONFIG_FILE, "utf-8");
    const config = JSON.parse(configRaw);
    if (Array.isArray(config?.models)) {
      // 只保留 enabled 的模型：停用的条目（如尚未登录的 CLI）不该继续出现在页面上
      const enabledModels = config.models.filter((m) => m.enabled !== false);
      const orderMap = new Map(enabledModels.map((m, i) => [m.id, i]));
      manifest.models = manifest.models.filter((m) => orderMap.has(m.id));
      manifest.models.sort((a, b) => {
        const ia = orderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const ib = orderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });

      if (!orderMap.has(manifest.defaultModel)) {
        manifest.defaultModel = enabledModels[0]?.id ?? manifest.models[0]?.id ?? null;
      }
    }
  } catch {
    // 读取配置失败时保持原序
  }

  if (!manifest.defaultModel) {
    manifest.defaultModel = modelEntry.id;
  }

  await writeJson(MANIFEST_FILE, manifest);
  return manifest;
}

// ─── 主流程 ──────────────────────────────────────────────────

async function generateForModel(context, modelEntry, { noAI = false, force = false } = {}) {
  const reportFile = path.join(REPORTS_DIR, `${modelEntry.id}.json`);
  const currentContextHash = computeContextHash(context);

  // 检查是否已有 AI 生成的报告，无 --force 则跳过
  if (!force && !noAI) {
    const existing = await readJson(reportFile, null);
    if (
      existing?.meta?.generatedBy === "ai" &&
      existing?.meta?.contextHash === currentContextHash &&
      existing?.meta?.promptVersion === PROFILE_PROMPT_VERSION &&
      existing?.meta?.disclosurePolicyVersion === DISCLOSURE_POLICY_VERSION
    ) {
      console.log(
        `   ⏭️  ${modelEntry.name} 已有最新 AI 报告 (${existing.meta.lastUpdated?.slice(0, 10)})，上下文与 prompt 未变化，跳过。使用 --force 强制重新生成`,
      );
      return existing;
    }
  }

  let report;
  if (noAI) {
    report = buildRuleBasedReport(context);
    report.meta.model = modelEntry.id;
    report.meta.modelName = modelEntry.name;
    report.meta.provider = modelEntry.provider;
    console.log(`   ℹ️  使用规则模板生成（${modelEntry.name}）`);
  } else {
    try {
      console.log(`   🤖 调用 ${modelEntry.name} (${modelEntry.id})...`);
      report = await generateReportWithAI(context, modelEntry);
      console.log(`   ✅ ${modelEntry.name} 报告生成成功`);
    } catch (error) {
      // 已有一份 AI 报告时绝不用规则模板覆盖：宁可留旧的好报告，也不让首屏退化成模板
      const existing = await readJson(reportFile, null);
      if (existing?.meta?.generatedBy === "ai") {
        console.warn(
          `   ⚠️  ${modelEntry.name} AI 生成失败，保留现有 AI 报告 (${existing.meta.lastUpdated?.slice(0, 10)}): ${error.message}`,
        );
        return existing;
      }
      console.warn(
        `   ⚠️  ${modelEntry.name} AI 生成失败，且无历史 AI 报告，回退规则模板: ${error.message}`,
      );
      report = buildRuleBasedReport(context);
      report.meta.model = modelEntry.id;
      report.meta.modelName = modelEntry.name;
      report.meta.provider = modelEntry.provider;
    }
  }

  await writeJson(reportFile, report);
  console.log(`   📄 已写入: ${reportFile}`);
  return report;
}

async function main() {
  const args = parseArgs();
  await loadEnv();

  // 读取模型配置
  const modelRegistry = await loadModelConfig();

  // 读取上下文数据
  const context = await readJson(CONTEXT_FILE, null);
  if (!context) {
    console.error(
      "❌ 未找到 data/author-context.json，请先运行: node scripts/build-author-context.mjs",
    );
    process.exit(1);
  }

  await fs.mkdir(REPORTS_DIR, { recursive: true });

  if (args.dryRun) {
    if (args.modelId && !modelRegistry.find((m) => m.id === args.modelId)) {
      console.error(`❌ 未知模型: ${args.modelId}\n可用模型: ${modelRegistry.map((m) => m.id).join(", ")}`);
      process.exit(1);
    }
    const entry = (args.modelId && modelRegistry.find((m) => m.id === args.modelId)) || modelRegistry[0];
    const systemPrompt = buildSystemPrompt();
    const userPrompt = buildUserPrompt(context, entry);
    await fs.mkdir(path.dirname(PROMPT_PREVIEW_FILE), { recursive: true });
    await fs.writeFile(
      PROMPT_PREVIEW_FILE,
      `# system (${systemPrompt.length} chars)\n\n${systemPrompt}\n\n# user (${userPrompt.length} chars)\n\n${userPrompt}\n`,
      "utf-8",
    );
    console.log(`📝 dry-run: system ${systemPrompt.length} 字符, user ${userPrompt.length} 字符 → ${PROMPT_PREVIEW_FILE}`);
    return;
  }

  if (args.all) {
    console.log(`\n🚀 为所有 ${modelRegistry.length} 个模型生成报告（并发上限 ${MAX_CONCURRENCY}）...${args.force ? " (--force 强制重新生成)" : ""}\n`);
    const tasks = modelRegistry.map((entry) => () =>
      generateForModel(context, entry, { noAI: args.noAI, force: args.force }),
    );
    const results = await runWithConcurrency(tasks, MAX_CONCURRENCY);
    // 汇总结果
    const summary = results.map((r, i) => {
      const name = modelRegistry[i].name;
      if (r.status === "fulfilled") {
        const by = r.value?.meta?.generatedBy ?? "unknown";
        return `   ${by === "ai" ? "✅" : "📋"} ${name}: ${by}`;
      }
      return `   ❌ ${name}: ${r.reason?.message ?? "未知错误"}`;
    });
    console.log("\n📊 生成结果汇总:");
    summary.forEach((s) => console.log(s));
    // 串行更新 manifest，避免写入竞态
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled") {
        await updateManifest(modelRegistry[i], r.value.meta);
      }
    }
  } else if (args.modelId) {
    // 指定模型
    const entry = modelRegistry.find((m) => m.id === args.modelId);
    if (!entry) {
      console.error(
        `❌ 未知模型: ${args.modelId}\n可用模型: ${modelRegistry.map((m) => m.id).join(", ")}`,
      );
      process.exit(1);
    }
    console.log(`\n🚀 为 ${entry.name} 生成报告...\n`);
    const report = await generateForModel(context, entry, { noAI: args.noAI, force: true }); // 指定模型时默认 force
    await updateManifest(entry, report.meta);
  } else {
    // 默认：使用第一个注册模型
    const entry = modelRegistry[0];
    console.log(`\n🚀 为默认模型 ${entry.name} 生成报告...\n`);
    const report = await generateForModel(context, entry, { noAI: args.noAI, force: args.force });
    await updateManifest(entry, report.meta);
  }

  console.log("\n✅ 报告生成完成");
}

main().catch((error) => {
  console.error("❌ 生成失败:", error.message);
  process.exit(1);
});
