/**
 * 对已生成的派生数据做隐私脱敏（家庭成员年龄），原地改写。
 *
 * 用法：
 *   node scripts/scrub-privacy.mjs            # 扫描并改写
 *   node scripts/scrub-privacy.mjs --check    # 只检查，残留则 exit 1（可放进 pre-publish）
 *
 * 各生成脚本（build-author-context / fetch-author-tweets / ai-process / chat-guides / source-docs）
 * 已在写盘前调用同一套规则；本脚本用于兜底和存量清理。
 */

import fs from "fs/promises";
import path from "path";
import { hasAnyAge, hasFamilyAge, redactAllAges, redactFamilyAgesDeep } from "./utils/privacy.mjs";

const ROOT_DIR = path.join(import.meta.dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

const JSON_FILES = [
  "ai-summaries.json",
  "ai-seo.json",
  "ai-article-chat-guides.json",
  "article-chat-guides.json",
  "author-context.json",
  "author-context.runtime.json",
  "author-tweets-cache.json",
  "tweets-cache.json",
  "author-profile-context.json",
  "author-profile-report.json",
  "fact-registry.json",
  "voice-profile.json",
  "structured-facts-aggregated.json",
  "structured-facts-gemini.json",
  "sources/blog-digest.json",
  "sources/github-profile.json",
];
const JSONL_FILES = ["source-docs/posts.jsonl", "source-docs/tweets.jsonl"];
const REPORT_GLOB_DIR = "reports";

const checkOnly = process.argv.includes("--check");

function redactReportDeep(value) {
  if (typeof value === "string") return redactAllAges(value);
  if (Array.isArray(value)) return value.map(redactReportDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, k === "url" || k === "link" ? v : redactReportDeep(v)]),
    );
  }
  return value;
}

function countHits(value, strict = false) {
  let hits = 0;
  const walk = (v) => {
    if (typeof v === "string") {
      if (strict ? hasAnyAge(v) : hasFamilyAge(v)) hits += 1;
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return hits;
}

async function processJson(relPath, { strict = false } = {}) {
  const filePath = path.join(DATA_DIR, relPath);
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
  const data = JSON.parse(raw);
  const before = countHits(data, strict);
  if (before === 0) return { relPath, before, after: 0 };
  const stats = { changed: 0 };
  // 画像报告只写作者本人：任何年龄都删；其余派生数据按亲属/自指语境判断
  const next = strict
    ? { ...redactReportDeep({ report: data.report }), meta: data.meta, ...Object.fromEntries(Object.entries(data).filter(([k]) => k !== "report" && k !== "meta")) }
    : redactFamilyAgesDeep(data, stats);
  const after = countHits(next, strict);
  if (!checkOnly) {
    await fs.writeFile(filePath, JSON.stringify(next, null, 2), "utf-8");
  }
  return { relPath, before, after, changed: stats.changed };
}

async function processJsonl(relPath) {
  const filePath = path.join(DATA_DIR, relPath);
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
  const lines = raw.split("\n");
  let before = 0;
  let after = 0;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    const obj = JSON.parse(line);
    const b = countHits(obj);
    if (b === 0) return line;
    before += b;
    const next = redactFamilyAgesDeep(obj);
    after += countHits(next);
    return JSON.stringify(next);
  });
  if (before > 0 && !checkOnly) {
    await fs.writeFile(filePath, out.join("\n"), "utf-8");
  }
  return { relPath, before, after };
}

async function main() {
  const results = [];
  for (const rel of JSON_FILES) results.push(await processJson(rel));
  for (const rel of JSONL_FILES) results.push(await processJsonl(rel));
  const reportFiles = await fs.readdir(path.join(DATA_DIR, REPORT_GLOB_DIR)).catch(() => []);
  for (const name of reportFiles) {
    if (name.endsWith(".json") && name !== "manifest.json") {
      results.push(await processJson(path.join(REPORT_GLOB_DIR, name), { strict: true }));
    }
  }

  let totalBefore = 0;
  let totalAfter = 0;
  for (const r of results) {
    if (!r) continue;
    totalBefore += r.before;
    totalAfter += r.after;
    if (r.before > 0) {
      console.log(
        `${checkOnly ? "🔍" : "🧹"} ${r.relPath}: ${r.before} 处年龄信息${checkOnly ? "" : ` → 剩余 ${r.after}`}`,
      );
    }
  }
  if (checkOnly) {
    if (totalBefore > 0) {
      console.error(`❌ 发现 ${totalBefore} 处年龄信息残留，运行 node scripts/scrub-privacy.mjs 清理`);
      process.exit(1);
    }
    console.log("✅ 未发现作者/亲属年龄信息");
    return;
  }
  console.log(`✅ 脱敏完成：${totalBefore} → ${totalAfter}`);
  if (totalAfter > 0) process.exit(1);
}

main().catch((err) => {
  console.error("❌ 脱敏失败:", err.message);
  process.exit(1);
});
