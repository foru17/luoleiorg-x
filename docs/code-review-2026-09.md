# luoleiorg-x 博客体系 Code Review（2026-09-06）

> 评审方式：只读通读 `src/`、`scripts/`、`worker/`、`data/`、部署配置；`pnpm typecheck` / `pnpm lint` 均通过。
> 评审模型：Claude Fable 5.1（主会话）+ Claude Opus 5（子代理全量扫描）。P1-3 / P1-4 两条已由主会话逐行复核。
> 本轮随评审顺手处理的项：见文末「本轮已处理」。其余项只记录、不动代码，等你排期。

## 总评

工程质量在个人博客里属上乘：类型检查零错误、lint 零告警，API 输入校验、SVG 转义、KV 缓存降级都做得自觉。风险集中在三处：**密钥以明文 `vars` 部署**；**面向公网的 `/api/chat` 实际没有任何有效防护**（Turnstile 代码写好却从未调用，内存限流在 Worker 上不成立）；**一个全局 Enter 键监听吞掉了全站链接/按钮的键盘操作**。此外 AI 分身链路有一个静默失效 bug 让每轮追问白烧一次模型调用，数据侧则是典型的"管道跑过一次就没人再跑"。

另外一个**线上事故级发现**：评审当天线上 AI 分身已经不可用——`AI_MODEL=gpt-5.4` 走 octopus.is26.com，上游持续 524 超时，前端只看到「Failed after 3 attempts」。本轮已切到 `gpt-5.5` 并实测恢复。

---

## 发现清单

### P0 严重

**1. 三个真实密钥以明文 `vars` 部署** — `wrangler.jsonc`（`AI_API_KEY`、`TELEGRAM_BOT_TOKEN`、`TURNSTILE_SECRET_KEY`）
`.gitignore` 已排除、git 历史干净；但 `vars` 在 Cloudflare Dashboard 明文可读，且落进构建产物 `dist/server/wrangler.json`。→ 改 `wrangler secret put`，并轮换现有 key。

**2. `/api/chat` 无人机验证 + 限流在 Worker 上失效 → 计费无上限** — `src/app/api/chat/route.ts:67-71`、`src/lib/rate-limit.ts:51`、`src/lib/turnstile.ts:3`、`src/app/layout.tsx:114`
`verifyTurnstileToken` 写好了、密钥配了、脚本也在每页加载了，但全仓零调用。`checkRateLimit` 用模块级 `Map`，Cloudflare 每个 isolate 独立且随时回收，`DAILY_MAX=100` 约束不到任何人。→ 限流迁到 `CACHE_KV` / Durable Object / CF Rate Limiting；Turnstile 要么接上要么整套删掉。

**3. 线上 AI 分身依赖单一上游别名，上游挂掉即全站聊天不可用** — `wrangler.jsonc:22`（`AI_MODEL`）、`src/app/api/chat/route.ts:64-71`
2026-09-06 实测 octopus 的 `gpt-5.4 / deepseek-v4-pro / kimi / glm / minimax / qwen3.x` 别名全部 524，只有 `gpt-5.5 / gemini / grok` 可用。路由只读一个 `AI_MODEL`，没有备用模型。→ 增加 `AI_FALLBACK_MODEL`（或按 provider 列表轮询），首个模型连续失败时自动切换，并把上游状态写进 Telegram 通知。

### P1 重要

**4. 全局 Enter 监听吞掉全站链接与按钮（键盘不可用）** — `src/components/ai-chat-provider.tsx:62-89`（已复核）
排除清单只有 `INPUT/TEXTAREA/SELECT/contentEditable/[role=dialog]/[role=combobox]/[data-ai-chat-panel]`，没有 `BUTTON` 和 `A`。键盘用户 Tab 到任意链接后按 Enter，`e.preventDefault(); setOpen(true)` → 导航被吞，弹出 AI 对话。→ 加 `BUTTON` / `A` 排除，或前置 `document.activeElement === document.body`。

**5. 会话搜索缓存 100% 失效（每轮追问白烧一次模型）** — `src/components/ai-chat-box.tsx:70-72` vs `src/lib/ai/chat-search.ts:527`（已复核）
客户端生成 `global:<uuid>` / `article:<slug>:<uuid>`，而 `SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{7,63}$/i` 不允许冒号且长度常超 64 → `getSessionCacheKey` 恒返回 `null` → `shouldReuseSearchContext` 恒 false → 每次追问重跑 keyword extraction + 全量检索。无测试覆盖。

**6. 请求体 `context.article` 直通 system prompt（prompt 注入）** — `route.ts:104` → `chat-route.ts:169-187` → `runtime-context.ts:640-665`
`summary/abstract/keyPoints/categories` 客户端值优先于服务端；`slug` 不校验存在性，不存在时 `title` 也完全由客户端决定。这些最终进入 `core-rules.ts:13` 声明为最高优先级的 L0 段落。→ slug 必须命中真实文章，正文字段一律以服务端为准。

**7. `messages` 无角色白名单、无形状校验、无单条长度上限** — `route.ts:95-122`
只 `slice(-20)` 且只校验最后一条 500 字。实测发一条没有 `parts` 的消息（`{"role":"user","content":"..."}`）会在 `convertToModelMessages` 里抛 `Cannot read properties of undefined (reading 'map')`，以流式 error 事件返回而不是 400。客户端也可注入 `role:"system"`，或用 19 条超长历史做 token 放大（叠加 P0-2 直接放大账单）。

**8. `/api/mcp` 批量数组无上限、无限流** — `src/app/api/mcp/route.ts:307-317`
`Promise.all(parsed.map(dispatch))`，一次 POST 可提交上万个 `search_articles`（每个全索引扫描）→ 打满 Worker CPU。→ 批量长度上限 + 接入限流。

**9. 错误状态码靠正则"猜"，可构造出非法 HTTP status** — `src/lib/ai/chat-utils.ts:209` + `route.ts:441-443`
`detail.match(/(\d{3})/)` 会抓到 request id / token 数里的三位数；若 >599，`Response.json(..., {status:999})` 在 Workers 抛 RangeError → 未捕获 500。同时 `detail.slice(0,200)` 把上游原始报错直接回给公网。

**10. Worker 服务端 bundle 塞进约 3.5 MB 静态 JSON** — `ai-data.ts:8,11`(750K+368K)、`article-chat-guides.ts:7`(922K)、`tweets.ts:3`(967K)、`utils.ts:100`(559K)；实测 `dist/server/index.js` 3.3 MB。→ 按 slug 查的大表搬 KV / R2。

**11. 运行时依赖的数据没有重建入口，已停在 3 月** — `runtime-context.ts:4`(`fact-registry.json`)、`core-identity.ts:2`(`voice-profile.json`)，均 2026-03-12；生成脚本 `build-fact-registry.mjs` / `build-voice-profile.mjs` 在 package.json 里没有任何 script。线上 AI 分身在用 3 月的事实库，而上游 `data/sources/*` 已更新到 6 月、推文缓存已更新到 9 月。

**12. `/api/profile` 与 `/about` 是两套不同版本的画像** — `api/profile/route.ts:11,63` 读 3-02 的 `author-profile-report.json`；`content/author-profile.ts` 读 `data/reports/*`。对外 JSON 端点长期输出旧画像。

**13. `legacy-v1.ts` 在 Worker 里用 `fs.readFileSync`** — `legacy-v1.ts:2,89-90`
`CHAT_PROMPT_VERSION=v1` 一旦上线必崩；且它被 `chat-prompt.ts:2` 静态 import，把 `node:fs` 无条件拉进 bundle。v1 已无用，建议整体删除。

**14. 聊天面板是自建 portal，无 dialog 语义 / 无 focus trap / 无 Esc** — `src/components/chat/chat-panel.tsx:99-238`；102-108 行遮罩是纯 `<div onClick>`，键盘与读屏都够不到关闭。项目已依赖 Radix Dialog，直接换掉。

### P2 建议

**性能**
- `chat/chat-message.tsx:20,25` 与 `chat/chat-panel.tsx:73-77,160-176` — markdown 解析在 render 中跑且未 memo，流式输出时每个 token 对全部历史消息重解析一次。抽 `React.memo` 子组件 + `useMemo`。
- `chat/use-chat-panel-controller.ts:17-19` — `useEffect` 依赖数组身份，每 token 触发一次 `scrollIntoView({behavior:"smooth"})`，动画被不断重启。改依赖 `.length`。
- `article-card.tsx:37-71,85-92` / `article-meta.tsx:36-38` — 封面与文章头图用内联 `background-image` 而非 `next/image`（无 srcset/lazy/priority），且 article-card 还额外用 `new window.Image()` 预加载同一张图。文章页头图是 LCP 元素。
- `app/about/page.tsx:54-66` → `about/client.tsx` — 把全部文章的封面映射 + 全部模型报告全量塞进客户端 props，而页面一次只渲染一份。模型数增加后（本轮 5 → 10 个）这个问题会放大，下一步应改成按 `?model=` 懒加载报告。
- `ai-chat-box.tsx:257-262` — 首页常驻的 3s `setInterval` 轮换 placeholder，页面隐藏也不停。加 visibility 门控。
- `public/search-index.json`（约 2 MB）被部署为静态资源但运行时无人消费——只被 `generate-pagefind-index.mjs:5` 当中间产物读。改写到 `.cache/`。
- `content/utils.ts:100` 用 `import.meta.glob` 引入 559 KB `image-dimensions.json`，而该模块被两个 `"use client"` 文件引用。目前被 tree-shaking 摘掉了，但只要客户端多一处引用就会进 bundle。拆到 server-only 模块。
- `/api/search/docs` 无 `Cache-Control`（`route.ts:107-111` + `force-dynamic`），搜索框每次输入都打穿 Worker。

**可访问性**
- `ui/command.tsx:18-27` — `Dialog.Content` 内无 `Dialog.Title`/`Description`，搜索弹窗无可访问名称。
- `chat/chat-panel.tsx:206-217` — 输入框只有 placeholder，无 label / `aria-label`。
- `article-card.tsx:76-79,107-112` — 同一卡片对同一 URL 渲染两个相邻 `<Link>`，其中图片那个内部无文字 → 读屏读到一个空链接 + 一个重复链接。

**暗色模式 / 对比度**（class 级核对）
- `ui/command.tsx:93` — `text-zinc-600` 与 `[cmdk-group-heading]:text-zinc-400` 无 dark 变体，弹窗暗底下分组标题约 2:1。
- `ui/command.tsx:80` — `CommandEmpty` 的 `text-zinc-500` 无 dark 变体。
- `tweet-card.tsx:79` — `@username` 用 `text-gray-500` 无 dark 变体。
- `pagination-nav.tsx:45,67` — 禁用态浅色约 1.5:1 / 暗色约 2.3:1，两端都远低于 AA。
- `site-footer.tsx:31` — 「加载中...」`text-zinc-300 dark:text-zinc-600`，两种模式都不可读。
- `site-footer.tsx:44,82,112` — 页脚 13px + `text-zinc-400 dark:text-zinc-500`，浅色约 2.6:1。
- `article-card.tsx:120,126,129` — 阅读量 `text-gray-400`(约 2.8:1) / 占位 `text-gray-300`(约 1.9:1)，首页每张卡片都出现。
- `article-bottom-nav.tsx:23` — 无封面回退底色 `bg-zinc-100` 缺 dark 变体，暗色下是两块刺眼白块。
- `about/model-switcher.tsx`（旧版）— 模型图标来自外部 favicon 代理，黑底 favicon 在暗色模式里看不清，且 `grok.com` 等域名代理直接失败。**本轮已改为仓库内置 currentColor SVG。**

**死代码 / 重复实现**
- `components/icons.tsx:91-98` `IconYouTube`、`ui/command.tsx:116-126` `CommandSeparator` — 导出后全仓零引用。
- `chat/chat-avatar.tsx:9,20-32,43-45` — `badgeVariant` 从未被传入，`"dot"`/`"none"` 两条分支永远走不到。
- `article-meta.tsx:11,23-32` — `hits` prop 唯一调用点 `app/[slug]/page.tsx:204` 从不传。
- `tweet-card-media-grid.tsx:52` 与 `chat/chat-tweet.tsx:64` 是同一份九宫格逻辑的两份拷贝。
- `about/about-hero.tsx:113,121,129` 的 GitHub/X/YouTube 图标是 `components/icons.tsx` 的本地重写。
- `wrangler.jsonc` 的 `AI_USE_MULTI_AGENT` 与 `UMAMI_WEBSITE_ID` 均为死配置（全仓零命中；后者因 `umami-config.ts:36-41` 硬编码 `DEFAULT_CONFIG`）。
- 7 个测试文件只有 2 个接进 npm script（`package.json:19-20`），其余 5 个永不运行。
- 脚本层重复：`stripMarkdown` 6 份、`readJson` 10 份、`writeJson` 5 份、`truncate` 3 份。
- `scripts/utils/load-env.mjs:8` 用 `new URL(import.meta.url).pathname`，路径含空格/中文会错，应用 `fileURLToPath`。
- `worker/index.ts:60` 注释指向已不存在的 `src/middleware.ts`（Next 16 改名为 `src/proxy.ts`）。
- `.profile-models.example.json`（旧版）有 3 处伪装 `"User-Agent": "claude-code/2.1.37"` 打火山引擎 coding 端点，有 ToS 风险且已提交进仓库。**本轮 example 文件已去掉 headers。**

正向确认：分享卡 SVG 全字段走 `escapeXml`（`article-share-card.ts:125`），无注入；无 `div+onClick`、无缺 `alt` 的 `<img>`；无 `"use client"` 文件直接 import 大 JSON。

---

## 过期 / 未引用的数据文件与脚本

**完全无引用，可直接删（约 2.5 MB，均在 git 里）**
`data/gemini-batch-input.jsonl`（2.5 MB）、`data/gemini-batch-job.json`、`data/structured-facts-aggregated.json.backup`、`data/fact-registry-audit-report.json`、`data/author-profile-context.json`

**陈旧但仍在用（需重跑管道）**
`fact-registry.json` / `voice-profile.json`（3-12，运行时 import，见 P1-11）；`data/source-docs/*`（3-12）；`tweets-cache.json` / `image-dimensions.json`（3-12，新文章图片尺寸会 miss 导致 CLS）；`ai-summaries.json` / `ai-seo.json` / `ai-skip-list.json` / `ai-article-chat-guides.json`（3-21）；`author-profile-report.json`（3-02，见 P1-12）

**疑似废弃脚本（全仓零引用）**
`scripts/audit-fact-registry.mjs`、`scripts/clean-structured-facts.mjs`、`scripts/export-blog-pdf.mjs`

**有产物无 npm 入口**：`build-source-docs.mjs`、`build-fact-registry.mjs`、`build-voice-profile.mjs`
**半废弃但不能直接删**：`generate-author-profile.mjs`（管道已被取代，产物还被 `/api/profile` 引用）

---

## 模型版本 / provider / 日期硬编码清单

| 位置 | 内容 | 本轮处理 |
|---|---|---|
| `wrangler.jsonc:20-22` | `AI_MODEL=gpt-5.4`（线上实际模型，上游已挂） | 已改 `gpt-5.5` |
| `wrangler.jsonc:4` | `compatibility_date: "2026-02-25"` | 未动（升级需单独回归） |
| `wrangler.example.jsonc:38` | `AI_MODEL: "gemini-2.0-flash"` | 已改 |
| `.env.example`（AI 段） | 默认 `qwen-plus`；注释示例 `gpt-4o` / `gemini-2.0-flash` / `deepseek-chat` | 已改 |
| `scripts/build-structured-facts-gemini.mjs:84` | 兜底 `gemini-2.0-flash` | 已改 `gemini-3-flash-preview` |
| `scripts/ai-process.mjs:106` | 报错提示 `AI_MODEL=qwen-plus` | 已改 |
| `scripts/generate-profile-report.mjs:9` | 用法注释 `--model=gpt-4o` | 已改 |
| `src/lib/content/llms-txt.ts:150` | 对外文案「GPT-5 / Gemini 系列模型生成」 | 已改为不绑定具体版本 |
| `.profile-models.example.json` + `data/reports/*` | 5 个 6 月的模型（GPT-5.5 还是规则兜底） | 已全量换新（见 `docs/about-profile-v5.md`） |
| `src/components/about/model-switcher.tsx` | `MODEL_COLORS` 按 provider 硬编码 | 已补 anthropic / grok / moonshot / minimax 等，未知 provider 走默认色 |
| `src/lib/chat-prompts/intent-ranking.ts:25` | 关键词表里的 `"kimi"` | 未动 |
| `src/lib/umami-config.ts:8-10` + `scripts/build-author-context.mjs:53-54` | Umami host + website id 各硬编码一份 | 未动 |
| `src/lib/image-proxy.ts:1` | `IMAGE_PROXY_HOST` | 未动 |
| `worker/agent-adapter.ts:17` | `SITE_URL`（与 `siteConfig.siteUrl` 重复） | 未动 |

建议把"当前使用的模型"收敛成单一来源（如 `src/lib/ai/models.ts`），对外文案从该常量渲染，避免页面写着一个版本、实际跑另一个版本的漂移。

---

## 本轮已处理

- 线上 AI 分身切到可用模型 `gpt-5.5`（`wrangler.jsonc` / `.env` / `.dev.vars`），本地与线上实测恢复流式回答。
- About 页模型图标改为仓库内置 currentColor SVG（`src/components/about/model-brand-icons.tsx`），不再依赖 `img.is26.com` favicon 代理；暗色模式可读。
- 画像生成脚本新增 `transport: "cli"` 通道（Claude Code / Codex / Grok / Kimi 本机 CLI），提示词升级到 `v5-ai-narrator`，报告新增 `tags / aiNote / timeline / perspectives / conversationStarters`，About 页对应新增四个区块。
- 示例配置与脚本提示里的过期模型名全部更新。
- 隐私：新增 `scripts/utils/privacy.mjs` + `pnpm privacy:scrub/check`，家庭成员年龄不再进入任何喂给 AI 的派生数据（清理存量 25 处），画像生成对家人疾病 / 年龄等敏感信息做致命拦截，失败时不再用规则模板覆盖已有 AI 报告。

## 建议的下一批（按性价比排序）

1. P1-4 Enter 键监听加 `BUTTON`/`A` 排除（1 行）。
2. P1-5 放宽 `SESSION_ID_PATTERN` 允许 `:`、长度到 128，补一个单测（几行）。
3. P0-1 密钥改 `wrangler secret put` 并轮换（半小时）。
4. P0-2 限流迁 KV + 接 Turnstile（半天）。
5. P0-3 `AI_FALLBACK_MODEL`（1 小时）。
6. P1-11 给 fact-registry / voice-profile 加 npm script 并重跑（半小时）。
