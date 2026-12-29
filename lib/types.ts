import { z } from "zod";

export const PERIODS = [30, 90, 180, 365] as const;

export const ResearchInputSchema = z.object({
  market: z.string().trim().max(200).optional().default(""),
  brand: z.string().trim().max(120).optional().default(""),
  brandDescription: z.string().trim().max(1000).optional().default(""),
  geography: z.string().trim().max(120).optional().default(""),
  periodDays: z.union([z.literal(30), z.literal(90), z.literal(180), z.literal(365)]).default(180),
  question: z.string().trim().min(10, "Сформулируйте исследовательский вопрос (от 10 символов)").max(1000),
  audience: z.string().trim().max(500).optional().default(""),
  targetAction: z.string().trim().max(180).refine((value) => !value ||
    (value.length >= 5 && !/(?:https?:|www\.|[<>\r\n])/iu.test(value)), "Опишите целевое действие без ссылок").optional(),
});
export type ResearchInput = z.infer<typeof ResearchInputSchema>;

export function researchTopic(input: ResearchInput) {
  return [input.brand, input.market].filter(Boolean).join(" · ") || input.question;
}

export const EVIDENCE_TYPES = [
  "primary_research",
  "company_announcement",
  "industry_media",
  "news",
  "report",
  "social",
  "expert_opinion",
  "other",
] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
export const ScoreValue = z.coerce.number().transform(clamp);

export const SourceSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string().url().nullable(),
  sourceName: z.string(),
  publishedAt: z.string().nullable(), // ISO date or null if unknown
  geography: z.string().nullable(),
  summary: z.string(),
  signal: z.string(),
  evidenceType: z.enum(EVIDENCE_TYPES).catch("other"),
  originHint: z.string().nullable(), // presumed primary source (study / event)
  verification: z.enum(["verified", "unverified", "demo"]),
  query: z.string().nullable().optional(),
  searchProvider: z.string().optional(),
  marketRelevance: z.enum(["russia", "international", "unconfirmed"]).optional(),
  excerpt: z.string().optional(),
  evidenceQuote: z.string().optional(),
  publishedOnPage: z.iso.date().optional(),
  addedPageExcerpt: z.boolean().optional(),
  sampleExcerpt: z.string().max(600).optional(),
});
export type Source = z.infer<typeof SourceSchema>;

/** Signal = one independent observation; may be covered by several publications (reprints). */
export const ObservationSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string(),
  primarySourceId: z.string().nullable(),
  sourceIds: z.array(z.string()).min(1),
  independence: z.enum(["confirmed", "unconfirmed"]),
  note: z.string().default(""),
});
export type Observation = z.infer<typeof ObservationSchema>;

export const ScoreComponentSchema = z.object({ value: ScoreValue, rationale: z.string() });
export const ScoresSchema = z.object({
  relevance: ScoreComponentSchema,
  evidence: ScoreComponentSchema,
  recency: ScoreComponentSchema,
  product: ScoreComponentSchema,
  advertising: ScoreComponentSchema,
});
export type Scores = z.infer<typeof ScoresSchema>;
export type ScoreKey = keyof Scores;

export const ProductOpportunitySchema = z.object({
  insight: z.string(),
  problem: z.string(),
  solution: z.string(),
  audience: z.string(),
  hypothesis: z.string(),
  quickTest: z.string(),
  successMetric: z.string(),
  risks: z.array(z.string()),
});
export type ProductOpportunity = z.infer<typeof ProductOpportunitySchema>;
export const ProductTestSchema = ProductOpportunitySchema.pick({
  solution: true, hypothesis: true, quickTest: true, successMetric: true,
}).extend({
  sourceIds: z.array(z.string().min(1)).min(1).max(4),
  guardrail: z.string().optional(),
});

export const CampaignConceptSchema = z.object({
  id: z.string(),
  name: z.string(),
  insight: z.string(),
  tension: z.string(),
  bigIdea: z.string(),
  keyMessage: z.string(),
  slogan: z.string(),
  audience: z.string(),
  toneOfVoice: z.string(),
  channels: z.array(z.object({ channel: z.string(), role: z.string() })),
  creatives: z.array(z.object({ format: z.string(), title: z.string(), description: z.string() })),
  socialPost: z.string(),
  videoConcept: z.string(),
  abTest: z.string(),
  kpis: z.array(z.string()),
  /** Facts the concept rests on, each linked to source ids of the trend. */
  evidenceLinks: z.array(z.object({ claim: z.string(), sourceIds: z.array(z.string()) })),
});
export type CampaignConcept = z.infer<typeof CampaignConceptSchema>;

export const TrendSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  shortDescription: z.string(),
  opportunity: z.string(),
  overview: z.object({
    description: z.string(),
    whatChanges: z.string(),
    whyNow: z.string(),
    consumerNeeds: z.array(z.string()),
    whyForBrand: z.string(),
    limitations: z.array(z.string()),
  }),
  observationIds: z.array(z.string()),
  scores: ScoresSchema,
  productOpportunity: ProductOpportunitySchema.nullable(),
  campaigns: z.array(CampaignConceptSchema),
});
export type Trend = z.infer<typeof TrendSchema>;

export const EffectEvidenceSchema = z.object({
  sourceId: z.string().min(1),
  stage: z.string().trim().min(2).max(100),
  geography: z.string().trim().min(2).max(100),
  metric: z.string().trim().min(2).max(100),
  result: z.string().trim().min(2).max(150),
  period: z.string().trim().min(2).max(100).nullable(),
  method: z.enum(["survey", "operator_report", "experiment", "observational"]),
  provenance: z.enum(["primary", "secondary", "unknown"]),
  scope: z.enum(["in_window", "historical", "uncertain"]),
});
export type EffectEvidence = z.infer<typeof EffectEvidenceSchema>;

export const ResearchEvidenceSchema = z.object({
  sufficiency: z.enum(["insufficient", "limited", "corroborated"]),
  findings: z.array(z.object({
    kind: z.enum(["reported_fact", "interpretation", "hypothesis"]),
    statement: z.string(),
    sourceIds: z.array(z.string()).min(1),
  })),
  contradictions: z.array(z.object({
    issue: z.string(),
    sourceIds: z.tuple([z.string(), z.string()]),
  })),
  effectReview: z.object({
    from: z.iso.date(),
    to: z.iso.date(),
    measurements: z.array(EffectEvidenceSchema).max(6),
  }).optional(),
});
export type ResearchEvidence = z.infer<typeof ResearchEvidenceSchema>;
export const FINDING_LABELS = {
  reported_fact: "Цитата источника",
  interpretation: "Интерпретация",
  hypothesis: "Гипотеза",
};

export const ResearchSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  mode: z.enum(["demo", "live"]),
  reviewedExample: z.object({ runId: z.string().min(1), reviewedAt: z.iso.date() }).optional(),
  model: z.string().nullable(),
  input: ResearchInputSchema,
  evidence: ResearchEvidenceSchema.optional(),
  title: z.string(),
  executiveSummary: z.string(),
  searchQueries: z.array(z.object({ angle: z.string(), query: z.string(),
    scope: z.enum(["russia", "international"]).optional() })),
  sources: z.array(SourceSchema),
  observations: z.array(ObservationSchema),
  trends: z.array(TrendSchema),
  productTests: z.array(ProductTestSchema).max(2).optional(),
  limitations: z.array(z.string()),
  stats: z.object({
    rawResults: z.number(), // publications returned by search before dedup
    duplicateUrls: z.number(), // exact URL duplicates removed
    unverifiedDropped: z.number(),
    missingContent: z.number().optional(),
    followUp: z.object({
      queries: z.number().int().nonnegative(),
      newSources: z.number().int().nonnegative(),
      pagesAttempted: z.number().int().nonnegative(),
      pagesRead: z.number().int().nonnegative(),
      comparisonsBefore: z.number().int().nonnegative(),
      comparisonsAfter: z.number().int().nonnegative(),
      searchCredits: z.number().nonnegative().nullable(),
      extractionCredits: z.number().nonnegative().nullable(),
    }).optional(),
    evidenceFunnel: z.object({
      inPeriod: z.number(),
      missingExcerpt: z.number(),
      considered: z.number(),
      irrelevant: z.number(),
      quoted: z.number(),
    }).optional(),
  }),
});
export type Research = z.infer<typeof ResearchSchema>;

/** Streaming events from /api/research */
export type StageId = "plan" | "search" | "extract" | "cluster" | "score" | "creative" | "report";
export type ResearchEvent =
  | { type: "stage"; stage: StageId; status: "running" | "done" | "error"; detail?: string }
  | { type: "result"; research: Research }
  | { type: "error"; code: string; message: string }
  | { type: "ping" };
