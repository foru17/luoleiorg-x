# AGENTS.md

Guidance for coding agents working on this blog project.

## Scope and Priorities

1. Follow this file for repo-specific workflows and conventions.
2. Follow direct user instructions over this file when they conflict.
3. Keep changes minimal and targeted. Match existing code style, including quotes and formatting.
4. Always check `docs/` for task-specific guidance. For complex tasks or significant changes, create or update the relevant docs and link related files.

## Content Management

Use `PostFrontmatter` in `src/lib/content/types.ts` for post metadata.

### Tweet Cards

Use only `tweetId` so the card reads its other fields from the cache.

```markdown
<TweetCard tweetId="1770112626657247620" />
```

See [TweetCard cache and costs](docs/tweet-card-system.md) before refreshing.

## Code Style Guidelines

### TypeScript

- Prefer explicit types on exported APIs
- Use `import type` for type-only imports
- Avoid `any`. Use `unknown` with type guards if needed

### React Components

- Use `"use client"` only when necessary (client-side hydration)
- Use kebab-case component filenames and export each component from its file.
- Hooks: `useXxx` naming
- Props interfaces: `XxxProps`

### Imports Order

1. React/Next.js built-ins
2. Third-party packages
3. Internal aliases (`@/components`, `@/lib`)
4. Relative imports (avoid if possible)

## Performance

- Keep API routes compatible with the Workers edge runtime.
- Keep handlers lightweight
- Cache responses when appropriate
- Use `React.cache()` for data fetching
- Lazy load images with `loading="lazy"`
- Use `next/script` for analytics. Defer with `lazyOnload` where possible (Umami). Google Analytics uses `afterInteractive`.

## Verification

- Before submitting, run `pnpm check` (including the privacy gate) and ensure `pnpm build` succeeds. Resolve lint errors and review warnings.
- Test in dev mode before finishing. Check UI changes visually.

## Security and costs

- `TWITTER_BEARER_TOKEN` → local `.env` for `pnpm fetch:tweets` (paid API). Confirm budget and call limits before refreshing.
- `CLOUDFLARE_API_TOKEN` → local `.env` for `pnpm deploy:vinext`. Before deploying, load the token into the environment, verify Workers deployment permissions and run `pnpm deploy:vinext:dry`. Confirm budget alerts before changing billable resources.
- Keep `AI_*`, `TELEGRAM_*` and `TURNSTILE_*` settings in sync between local `.env` and Worker `wrangler.jsonc`. Use Worker secrets for sensitive values.
- `.env` is gitignored (never commit secrets)
- Limit API tokens to the minimum required scopes
- No sensitive data in client-side code
