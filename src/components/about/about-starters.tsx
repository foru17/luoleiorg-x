"use client";

import { MessageCircle } from "lucide-react";
import { useAIChat } from "@/components/ai-chat-provider";

interface AboutStartersProps {
  starters: string[];
}

/**
 * "跟他聊什么最来劲"：AI 从内容里挑出的话题。
 * 站内有 AI 分身，所以顺手给一个入口，点开就能接着聊。
 */
export function AboutStarters({ starters }: AboutStartersProps) {
  const { setOpen, resetEntryContext } = useAIChat();

  if (starters.length === 0) return null;

  const openChat = () => {
    resetEntryContext();
    setOpen(true);
  };

  return (
    <section className="rounded-2xl border border-zinc-200/80 bg-white/70 p-5 dark:border-zinc-800/80 dark:bg-zinc-900/60">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            跟他聊什么最来劲
          </h2>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            AI 从他写过的东西里挑的，真人和 AI 分身都接得住
          </p>
        </div>
        <button
          type="button"
          onClick={openChat}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-zinc-600 dark:hover:text-zinc-100"
        >
          <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
          先问问 AI 分身
        </button>
      </div>
      <ul className="mt-4 space-y-2">
        {starters.map((starter, index) => (
          <li
            key={starter}
            className="flex gap-3 rounded-xl border border-zinc-200/70 bg-white px-4 py-3 text-sm leading-7 text-zinc-700 dark:border-zinc-800/80 dark:bg-zinc-900/70 dark:text-zinc-300"
          >
            <span className="mt-[3px] inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-zinc-100 font-mono text-[11px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
              {index + 1}
            </span>
            <span>{starter}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
