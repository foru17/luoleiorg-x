import type { PerspectiveItem } from "@/lib/content/author-profile";

interface AboutPerspectivesProps {
  items: PerspectiveItem[];
}

const AUDIENCE_EMOJIS: Array<[RegExp, string]> = [
  [/同行|工程师|开发|程序/u, "🧑‍💻"],
  [/合作|招聘|找他|雇|产品/u, "🤝"],
  [/路过|读者|随便|闲逛|访客/u, "☕"],
  [/折腾|同款|买|设备|网络/u, "🔧"],
  [/旅行|跑步|生活|城市/u, "🌍"],
  [/AI|模型/u, "🤖"],
];

function getEmoji(audience: string): string {
  for (const [pattern, emoji] of AUDIENCE_EMOJIS) {
    if (pattern.test(audience)) return emoji;
  }
  return "👀";
}

export function AboutPerspectives({ items }: AboutPerspectivesProps) {
  if (items.length === 0) return null;

  return (
    <section className="rounded-2xl border border-zinc-200/80 bg-white/70 p-5 dark:border-zinc-800/80 dark:bg-zinc-900/60">
      <h2 className="text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
        换个身份看他
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        你是谁，决定了他哪部分内容对你最有用
      </p>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {items.map((item) => (
          <article
            key={item.audience}
            className="rounded-xl border border-zinc-200/70 bg-white p-4 dark:border-zinc-800/80 dark:bg-zinc-900/70"
          >
            <div className="flex items-center gap-2">
              <span className="text-base" aria-hidden="true">
                {getEmoji(item.audience)}
              </span>
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {item.audience}
              </h3>
            </div>
            <p className="mt-2 text-sm leading-7 text-zinc-700 dark:text-zinc-300">
              {item.note}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}
