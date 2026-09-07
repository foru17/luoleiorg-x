# About 页 AI 画像 v5（2026-09）

`/about` 的「AI 视角下的罗磊」由多个模型各自生成一份报告，访客可切换视角。本文记录 v5 的改动、生成通道和日常维护命令。历史背景见 `about-page-ai-profile-prd.md`。

## 这次改了什么

| 项 | v4（2026-06） | v5（2026-09） |
|---|---|---|
| 叙述视角 | 第三方编辑口吻，禁止"我" | **AI 作为叙述者**，"我"指模型自己，罗磊用"他"；允许模型有偏好和判断 |
| 报告字段 | hero / identities / strengths / styles / proofs | 新增 `tags`、`aiNote`（AI 第一人称观察）、`timeline`（阶段变化）、`perspectives`（换身份看他）、`conversationStarters`（跟他聊什么最来劲） |
| 上下文 | 20 篇代表文章 + 20 条高互动推文 | 36 + 36，其余仍以标题/片段速览形式全量给出 |
| 模型来源 | 只支持 OpenAI 兼容 HTTP | 新增 **本机 agent CLI 通道**（Claude Code / Codex / Grok / Kimi），不走 API key |
| 模型阵容 | GPT-5.5（实际是规则兜底）/ MiniMax / GLM 5.1 / DeepSeek V4 Pro / Kimi K2.6 | Claude Fable 5.1 / GPT-6 / Grok 4.6 / Kimi K3 / Gemini 3 Flash / DeepSeek V4 Pro / GLM 5.2 / MiniMax（GPT-5.5、Kimi K2.6 与同厂新版本重复，已停用） |
| 模型图标 | `img.is26.com` favicon 代理（暗色模式看不清、部分域名失败） | 仓库内置 currentColor SVG（`src/components/about/model-brand-icons.tsx`，来源 @lobehub/icons-static-svg，MIT） |

提示词版本号：`PROFILE_PROMPT_VERSION = "v5-ai-narrator"`（`scripts/generate-profile-report.mjs`）。版本号变化会让所有模型在下次 `--all` 时重新生成。

## 生成通道

`.profile-models.json`（gitignored，示例见 `.profile-models.example.json`）每个条目：

```jsonc
// HTTP（OpenAI 兼容）
{ "id": "gpt-5.5", "baseUrl": "https://octopus.is26.com/v1", "apiKey": "...", "apiModel": "gpt-5.5", "stream": true }

// 本机 CLI
{ "id": "claude-fable-5.1", "transport": "cli", "cli": "claude", "cliModel": "claude-fable-5-1", "timeoutMs": 1500000 }
{ "id": "gpt-6",            "transport": "cli", "cli": "codex",  "cliModel": "gpt-6-astra", "cliOptions": { "reasoningEffort": "high" } }
{ "id": "grok-4.6",         "transport": "cli", "cli": "grok",   "cliModel": "grok-4.6" }
{ "id": "kimi-k3",          "transport": "cli", "cli": "kimi",   "cliModel": "kimi-code/k3" }
```

- `apiModel`：发给 API 的模型名，默认取 `id`。用于 octopus 这类"别名网关"（`gemini` 实际是 gemini-3-flash-preview）。
- CLI 通道在临时目录里跑，禁用工具/记忆/子代理，只拿最终文本；`claude` 用 `--system-prompt` 替换默认系统提示，`grok` 用 `--system-prompt-override`，`codex` / `kimi` 没有系统提示入口，system + user 合并后一次喂入。
- 可用环境变量覆盖二进制路径：`PROFILE_CLAUDE_BIN` / `PROFILE_CODEX_BIN` / `PROFILE_GROK_BIN` / `PROFILE_KIMI_BIN`。
- 报告 `meta` 新增 `modelVersion`（实际模型号）和 `transport`（`http` / `cli:claude` / `local`）。

前置条件：`claude`、`codex`（≥ 0.153，gpt-6-astra 需要）、`grok`、`kimi` 已登录。`kimi` 用 `kimi login` 走设备码；kimi 路径把整段 prompt 作为命令行参数传入（约 70 KB，Linux 单参数上限 128 KB），2026-09-07 在 macOS 实测可用（约 3 分钟）。

## 日常命令

```bash
pnpm fetch:tweets:author           # 刷新 X 数据（需 TWITTER_BEARER_TOKEN）
pnpm profile:context               # 重建 data/author-context.json（+ runtime 精简版）
pnpm profile:all                   # 只补缺/过期的报告
pnpm profile:force                 # 全部重跑
node scripts/generate-profile-report.mjs --model=gpt-6        # 单个模型（默认 force）
node scripts/generate-profile-report.mjs --dry-run --model=x  # 只导出 prompt 到 .cache/profile-prompt-preview.md
```

生成失败时不会覆盖已有的 AI 报告：脚本会保留旧报告并打印警告；只有该模型从未成功过时才写规则模板兜底（`generatedBy: "rule-based"`，页面按钮不显示「AI」角标，`author-profile.ts` 会把默认视角切到第一个真正的 AI 报告）。

隐私门禁：`validateAndNormalizeReport` 会扫描家人疾病、医疗、求助、证件号、**任何年龄表述**（他本人和家人的）等敏感信息，命中视为致命错误（重试一次，仍命中则不落盘）；系统提示词里对应有硬禁令。

年龄在更上游就被拦掉：`scripts/utils/privacy.mjs` 的 `redactFamilyAges` 会把亲属称谓、作者自指词（作者/我/间隔年/骑行西藏等）附近的年龄表达删掉，第三方人物和规则性年龄不动；对画像报告则用 `redactAllAges` 一刀切，所有派生数据写盘前都会过一遍（作者上下文、推文缓存、AI 摘要 / SEO、聊天指南、source-docs）；存量数据用 `pnpm privacy:scrub` 清理，`pnpm build` 里的 `privacy:check` 有残留会直接失败。原始博客正文不改。

## 页面结构（自上而下）

1. Hero：一句话 + 展开介绍 + 来源/模型/时间条
2. Tags：6–10 个短标签
3. **AI 的私心话**（`aiNote`）：署名式引言卡，模型第一人称
4. 如果你认识他（`styles`）
5. 他的不同面（`identities`）
6. **这些年他在忙什么**（`timeline`）
7. **换个身份看他**（`perspectives`）
8. 做事哲学（`strengths`）
9. 代表内容（`proofs`：文章 / 推文 / 项目）
10. **跟他聊什么最来劲**（`conversationStarters`，带「先问问 AI 分身」入口）
11. 声明

新字段全部可选：旧版报告（无这些字段）仍能正常渲染。

## 已知限制

- octopus.is26.com 的别名网关只保证 `gpt-5.5` / `gemini` / `grok` 可用；其余别名 2026-09-06 全部 524，对应模型请走各家直连（DeepSeek / 火山方舟）或本机 CLI。
- 报告全量随页面一次下发（约 8 份 × 10 KB），模型再多就该改成按 `?model=` 懒加载（见 `code-review-2026-09.md` P2）。
