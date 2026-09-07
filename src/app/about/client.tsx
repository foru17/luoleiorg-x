"use client";

import { useMemo } from "react";
import type {
  ProfileManifest,
  ProfileMeta,
  ProfileReport,
} from "@/lib/content/author-profile";
import { AboutModelClient } from "@/components/about/about-model-client";
import { AboutHero } from "@/components/about/about-hero";
import { AboutTags } from "@/components/about/about-tags";
import { AboutAiNote } from "@/components/about/about-ai-note";
import { AboutStyles } from "@/components/about/about-styles";
import { AboutIdentity } from "@/components/about/about-identity";
import { AboutTimeline } from "@/components/about/about-timeline";
import { AboutPerspectives } from "@/components/about/about-perspectives";
import { AboutStrengths } from "@/components/about/about-strengths";
import { AboutProofs } from "@/components/about/about-proofs";
import { AboutStarters } from "@/components/about/about-starters";
import { AboutDisclaimer } from "@/components/about/about-disclaimer";

interface SerializedReport {
  modelId: string;
  meta: ProfileMeta;
  report: ProfileReport;
}

interface AboutPageClientProps {
  manifest: ProfileManifest;
  reports: SerializedReport[];
  postCovers: Record<string, string>;
}

export function AboutPageClient({ manifest, reports, postCovers }: AboutPageClientProps) {
  // 构建 modelId → report 的快速查找映射
  const reportMap = useMemo(() => {
    const map = new Map<string, SerializedReport>();
    for (const r of reports) {
      map.set(r.modelId, r);
    }
    return map;
  }, [reports]);

  const modelIconMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const model of manifest.models) {
      map.set(model.id, model.icon);
    }
    return map;
  }, [manifest.models]);

  return (
    <AboutModelClient
      defaultModelId={manifest.defaultModel}
      models={manifest.models}
    >
      {(activeModelId) => {
        const activeReport =
          reportMap.get(activeModelId) ??
          reportMap.get(manifest.defaultModel) ??
          reports[0];
        if (!activeReport) return null;

        const { meta, report } = activeReport;
        const icon = modelIconMap.get(activeReport.modelId) ?? "";

        return (
          <div className="mt-6 space-y-6">
            <AboutHero
              title={report.hero.title}
              summary={report.hero.summary}
              intro={report.hero.intro}
              meta={meta}
            />

            {report.tags && report.tags.length > 0 && (
              <AboutTags tags={report.tags} />
            )}

            {report.aiNote ? (
              <AboutAiNote note={report.aiNote} meta={meta} icon={icon} />
            ) : null}

            <AboutStyles styles={report.styles} />

            <AboutIdentity identities={report.identities} />

            {report.timeline && report.timeline.length > 0 && (
              <AboutTimeline items={report.timeline} />
            )}

            {report.perspectives && report.perspectives.length > 0 && (
              <AboutPerspectives items={report.perspectives} />
            )}

            <AboutStrengths strengths={report.strengths} />

            <AboutProofs
              posts={report.proofs.posts}
              tweets={report.proofs.tweets}
              projects={report.proofs.projects}
              postCovers={postCovers}
            />

            {report.conversationStarters && report.conversationStarters.length > 0 && (
              <AboutStarters starters={report.conversationStarters} />
            )}

            <AboutDisclaimer disclaimer={report.disclaimer} meta={meta} />
          </div>
        );
      }}
    </AboutModelClient>
  );
}
