import type { AiNote, ProfileMeta } from "@/lib/content/author-profile";
import { MODEL_ICON_PATHS, ModelBrandIcon } from "./model-brand-icons";

interface AboutAiNoteProps {
  note: AiNote;
  meta: ProfileMeta;
  icon: string;
}

/**
 * AI 叙述者的第一人称观察：这一块是"让 AI 来介绍他"最直接的体现，
 * 每个模型的语气和偏好都不一样，所以做成署名式的引言卡片。
 */
export function AboutAiNote({ note, meta, icon }: AboutAiNoteProps) {
  const hasIcon = Boolean(MODEL_ICON_PATHS[icon]);

  return (
    <section
      aria-label={`${meta.modelName} 的观察`}
      className="relative overflow-hidden rounded-2xl border border-violet-200/70 bg-gradient-to-br from-violet-50/80 via-white to-white p-5 md:p-6 dark:border-violet-900/50 dark:from-violet-950/30 dark:via-zinc-900/70 dark:to-zinc-900/70"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-3 right-4 select-none text-7xl font-serif leading-none text-violet-200/70 dark:text-violet-900/50"
      >
        &rdquo;
      </span>

      <div className="flex items-center gap-2 text-xs font-medium text-violet-700 dark:text-violet-300">
        {hasIcon ? (
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-violet-200/80 bg-white text-violet-700 dark:border-violet-800/60 dark:bg-zinc-900 dark:text-violet-300">
            <ModelBrandIcon icon={icon} className="h-3.5 w-3.5" />
          </span>
        ) : null}
        <span>{meta.modelName} 的私心话</span>
      </div>

      <h2 className="mt-3 text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
        {note.title}
      </h2>
      <p className="mt-2 max-w-3xl text-[15px] leading-8 text-zinc-700 [font-family:var(--font-serif-cn)] dark:text-zinc-300">
        {note.content}
      </p>
    </section>
  );
}
