"use client";

import { useState } from "react";
import Image from "next/image";
import type { ModelEntry } from "@/lib/content/author-profile";
import { getFaviconUrlForSite } from "@/lib/favicon";
import { MODEL_ICON_PATHS, ModelBrandIcon } from "./model-brand-icons";

interface ModelSwitcherProps {
  models: ModelEntry[];
  activeModelId: string;
  onModelChange: (modelId: string) => void;
}

interface ModelColor {
  bg: string;
  border: string;
  text: string;
}

const MODEL_COLORS: Record<string, ModelColor> = {
  anthropic: {
    bg: "bg-orange-50 dark:bg-orange-950/30",
    border: "border-orange-200 dark:border-orange-800",
    text: "text-orange-700 dark:text-orange-300",
  },
  openai: {
    bg: "bg-zinc-100 dark:bg-zinc-800/40",
    border: "border-zinc-300 dark:border-zinc-700",
    text: "text-zinc-800 dark:text-zinc-200",
  },
  grok: {
    bg: "bg-stone-100 dark:bg-stone-800/40",
    border: "border-stone-300 dark:border-stone-700",
    text: "text-stone-800 dark:text-stone-200",
  },
  gemini: {
    bg: "bg-blue-50 dark:bg-blue-950/30",
    border: "border-blue-200 dark:border-blue-800",
    text: "text-blue-700 dark:text-blue-300",
  },
  qwen: {
    bg: "bg-violet-50 dark:bg-violet-950/30",
    border: "border-violet-200 dark:border-violet-800",
    text: "text-violet-700 dark:text-violet-300",
  },
  moonshot: {
    bg: "bg-emerald-50 dark:bg-emerald-950/30",
    border: "border-emerald-200 dark:border-emerald-800",
    text: "text-emerald-700 dark:text-emerald-300",
  },
  minimax: {
    bg: "bg-pink-50 dark:bg-pink-950/30",
    border: "border-pink-200 dark:border-pink-800",
    text: "text-pink-700 dark:text-pink-300",
  },
  deepseek: {
    bg: "bg-sky-50 dark:bg-sky-950/30",
    border: "border-sky-200 dark:border-sky-800",
    text: "text-sky-700 dark:text-sky-300",
  },
  zhipu: {
    bg: "bg-amber-50 dark:bg-amber-950/30",
    border: "border-amber-200 dark:border-amber-800",
    text: "text-amber-700 dark:text-amber-300",
  },
};

// 旧配置里的 icon 别名 → 当前图标 key
const ICON_ALIASES: Record<string, string> = {
  kimi: "moonshot",
  google: "gemini",
  xai: "grok",
  zai: "zhipu",
  alibaba: "qwen",
};

function resolveIconKey(icon: string): string {
  return ICON_ALIASES[icon] ?? icon;
}

const DEFAULT_COLOR: ModelColor = {
  bg: "bg-zinc-50 dark:bg-zinc-900/30",
  border: "border-zinc-200 dark:border-zinc-800",
  text: "text-zinc-700 dark:text-zinc-300",
};

function getModelColors(icon: string): ModelColor {
  return MODEL_COLORS[resolveIconKey(icon)] ?? DEFAULT_COLOR;
}

export function ModelSwitcher({
  models,
  activeModelId,
  onModelChange,
}: ModelSwitcherProps) {
  return (
    <div
      role="group"
      aria-label="切换 AI 模型视角"
      className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200/80 bg-zinc-50/80 p-1 dark:border-zinc-800/80 dark:bg-zinc-900/40"
    >
      {models.map((model) => {
        const isActive = model.id === activeModelId;
        const colors = getModelColors(model.icon);

        return (
          <button
            key={model.id}
            type="button"
            onClick={() => onModelChange(model.id)}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-all duration-200 ${
              isActive
                ? `${colors.bg} ${colors.border} ${colors.text} border shadow-sm`
                : "border border-transparent text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800/60 dark:hover:text-zinc-200"
            }`}
            aria-pressed={isActive}
            title={`${model.name} · ${model.provider}`}
          >
            <ModelIcon icon={model.icon} providerSite={model.providerSite} />
            <span>{model.name}</span>
            {model.generatedBy === "ai" && (
              <span className="ml-0.5 text-[10px] opacity-60">AI</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ─── Model icon ──────────────────────────────────────────────
// 优先用仓库内置的品牌 SVG（currentColor，亮/暗模式都可读）；
// 没有内置图标的 provider 再退回 favicon 代理；再不行给一个圆点占位。

function ModelIcon({
  icon,
  providerSite,
}: {
  icon: string;
  providerSite: string;
}) {
  const iconKey = resolveIconKey(icon);
  if (MODEL_ICON_PATHS[iconKey]) {
    return <ModelBrandIcon icon={iconKey} className="h-4 w-4" />;
  }
  return <ProviderFavicon url={getFaviconUrlForSite(providerSite)} />;
}

function ProviderFavicon({ url }: { url: string | null }) {
  const [failed, setFailed] = useState(false);

  if (!url || failed) {
    return <FallbackIcon />;
  }

  return (
    <Image
      src={url}
      alt=""
      width={16}
      height={16}
      sizes="16px"
      className="h-4 w-4 shrink-0 rounded-sm object-contain"
      onError={() => setFailed(true)}
    />
  );
}

function FallbackIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-4 w-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}
