import { z } from "zod";

export const questionViews = ["pending", "answered", "mine", "drafts"] as const;
export type QuestionView = typeof questionViews[number];

export const questionFeedQuery = z.object({
  view: z.enum(questionViews).default("pending"),
  topic: z.string().trim().max(24).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0)
}).strict();

export const createQuestionInput = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(5_000).default(""),
  topic: z.string().trim().max(24).default(""),
  visibility: z.enum(["private", "community"])
}).strict();

export const questionAnswerInput = z.object({
  content: z.string().trim().min(1).max(20_000),
  source: z.enum(["manual", "platform", "google"]),
  publish: z.boolean()
}).strict();

export const questionNoteInput = z.object({ answerId: z.string().min(1).max(100) }).strict();

export type CreateQuestionInput = z.input<typeof createQuestionInput>;
export type QuestionAnswerInput = z.infer<typeof questionAnswerInput>;
export type QuestionAnswer = Omit<QuestionAnswerInput, "publish"> & { id: string; mine: boolean };
export interface StudentQuestion {
  id: string;
  title: string;
  detail: string;
  topic: string;
  visibility: CreateQuestionInput["visibility"];
  createdAt: string;
  mine: boolean;
  answerCount: number;
  answered: boolean;
  draft: Omit<QuestionAnswerInput, "publish"> | null;
}
export interface QuestionFeed {
  questions: StudentQuestion[];
  topics: string[];
  nextOffset: number | null;
}
