import type { TimelineItem } from "@/lib/content/author-profile";

interface AboutTimelineProps {
  items: TimelineItem[];
}

export function AboutTimeline({ items }: AboutTimelineProps) {
  if (items.length === 0) return null;

  return (
    <section className="rounded-2xl border border-zinc-200/80 bg-white/70 p-5 dark:border-zinc-800/80 dark:bg-zinc-900/60">
      <h2 className="text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
        这些年他在忙什么
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        按内容的阶段变化划分，不是简历
      </p>

      <ol className="relative mt-5 space-y-6 border-l border-zinc-200 pl-5 dark:border-zinc-800">
        {items.map((item, index) => (
          <li key={`${item.period}-${item.title}`} className="relative">
            <span
              aria-hidden="true"
              className={`absolute -left-[25px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-white dark:border-zinc-900 ${
                index === items.length - 1
                  ? "bg-violet-500 ring-4 ring-violet-100 dark:bg-violet-400 dark:ring-violet-950/60"
                  : "bg-zinc-300 dark:bg-zinc-600"
              }`}
            />
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="font-mono text-xs tabular-nums text-zinc-500 dark:text-zinc-400">
                {item.period}
              </span>
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {item.title}
              </h3>
            </div>
            <p className="mt-1.5 text-sm leading-7 text-zinc-700 dark:text-zinc-300">
              {item.note}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}
