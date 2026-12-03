import type {
  AppearanceSettings,
  Book,
  BookChapter,
  BookContent,
  ChatMessage,
  CreateSmartBookNoteInput,
  ReaderOutlineResponse,
  SmartBookNote,
  UpdateSmartBookNoteInput,
  StudentNote,
  CreateStudentNoteInput,
  UpdateStudentNoteInput,
  CreateStudentNoteFromHistoryInput,
  StudentAiAskInput,
  StudentAiAskResponse,
  GuestAnswerContent, CreateQuestionInput, QuestionAnswerInput, QuestionFeed, QuestionView, QuestionAnswer
} from "@ai-smartbook/schema";
import type {
  StudentAuthMeResponse,
  StudentProfile
} from "@ai-smartbook/auth/browser";
import type { LearningHistoryEntry } from "./learningHistory";

export { type StudentAuthMeResponse, type StudentProfile } from "@ai-smartbook/auth/browser";

export interface PublicSiteConfig {
  siteTitle: string;
  siteSubtitle: string;
  homeGreeting: string;
  homeInputPlaceholder: string;
  guestAiEnabled: boolean;
  guestDailyLimit: number;
  studentLoginEnabled: boolean;
  maintenanceNotice: string;
}

/** Public, per-guest daily quota snapshot from GET /api/public/guest-quota. */
export interface PublicGuestQuota {
  guestAiEnabled: boolean;
  dailyLimit: number;
  usedCount: number;
  remainingCount: number;
  blocked: boolean;
}

export type GuestQuestionCategory =
  | "auto"
  | "programming"
  | "math"
  | "humanities"
  | "cybersecurity"
  | "教材問答";
export type GuestProviderPreference = "auto" | "openai" | "gemini" | "kimi" | "qwen";

export type GuestAnswerStatus =
  | "success"
  | "incomplete"
  | "limit_reached"
  | "rate_limited"
  | "busy"
  | "disabled"
  | "error";

export interface GuestAskResponse {
  requestId: string;
  question?: string;
  status: GuestAnswerStatus;
  answer?: string;
  message?: string;
  remainingGuestQuestions?: number;
  requiresLoginForMore?: boolean;
  retryAfterSeconds?: number;
  retryable?: boolean;
  mode?: "live" | "mock";
  /** Structured, allowlisted learning content preferred by the renderer. */
  structuredAnswer?: GuestAnswerContent;
  /**
   * One-time high-entropy recovery token, returned ONLY when a new answer is
   * created. The client must persist it to restore the answer after a refresh.
   * It is never returned by the recovery endpoint and must never be logged.
   */
  recoveryToken?: string;
}

export interface BookDetail extends Book {
  chapters: BookChapter[];
  pdfFileId?: string | null;
  pdfFileName?: string | null;
}

export interface ChatResponse {
  sessionId: string;
  answer: string;
  chatMode: string;
  source?: string;
  provider?: string;
  model?: string;
  matchedQuestion?: string;
  messages: ChatMessage[];
}

export type ReaderProgressEventType = "page_view" | "page_complete" | "chapter_complete" | "note_captured";
export type ReaderActionType = "current_page" | "current_chapter" | "note_captured";

export interface ReaderProgressSummary {
  bookId: string;
  currentPage: number | null;
  currentChapterId: string | null;
  completedPagesCount: number;
  completedChapterIds: string[];
  completionPercentage: number | null;
  updatedAt: string | null;
}

export type KnowledgePointStatus = "available" | "completed";

export type KnowledgePoint = {
  id: string;
  chapterId: string;
  title: string;
  summary: string;
  sourcePageStart: number | null;
  sourcePageEnd: number | null;
  importance: "low" | "medium" | "high";
  difficulty: "basic" | "intermediate" | "advanced";
  status: KnowledgePointStatus;
};

export type KnowledgePointsQuery = {
  chapterId?: string;
};

export interface SaveReaderProgressPayload {
  page?: number;
  chapterId?: string;
  eventType?: ReaderProgressEventType;
  source?: string;
}

export interface CompleteReaderActionPayload {
  actionType: ReaderActionType;
  page?: number;
  chapterId?: string;
  source?: string;
}

export class StudentApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "StudentApiError";
  }
}

/** Public success shape of POST /api/student/books/:bookId/rag-ask. */
export interface BookRagCitation {
  chunkId: string;
  label: string;
  locator?: string;
  start?: number;
  end?: number;
  evidenceQuote?: string;
  contentHash?: string;
  hashAlgorithm?: "sha256";
}

export interface BookRagEvidence {
  quote: string;
  contentHash: string;
  hashAlgorithm: "sha256";
  chunkId: string;
  start: number;
  end: number;
}

export type BookRagClaimStatus = "supported" | "unsupported";
export type BookRagClaimRiskCategory = "general" | "number" | "date" | "formula" | "proper_noun";

export interface BookRagClaim {
  claimId: string;
  text: string;
  answerStart: number;
  answerEnd: number;
  status: BookRagClaimStatus;
  riskCategory?: BookRagClaimRiskCategory;
  citationChunkIds: string[];
  evidence: BookRagEvidence[];
}

export interface BookRagAnswer {
  contractVersion: number;
  requestId: string;
  answer: string;
  citations: BookRagCitation[];
  confidence: "high" | "medium" | "low";
  grounding: "verified" | "unverified" | "abstained";
  citationStatus: "verified" | "not_checked" | "invalid";
  abstained: boolean;
  abstentionReason?: "NO_EVIDENCE" | "INJECTION_BLOCKED" | "INSUFFICIENT_EVIDENCE";
  claims?: BookRagClaim[];
  unsupportedClaimCount?: number;
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    credentials: "same-origin",
    ...init
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new StudentApiError(res.status, data.error || "STUDENT_API_ERROR", data.message || data.error || `${res.status} ${res.statusText}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function httpWithSession<T>(path: string, sessionId: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  headers.set("X-Student-Session-Id", sessionId);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, credentials: "same-origin", headers });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new StudentApiError(res.status, data.error || "STUDENT_API_ERROR", data.message || data.error || `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

async function httpWithOptionalSession<T>(
  path: string,
  sessionId: string | undefined,
  init?: RequestInit
): Promise<T> {
  if (!sessionId) {
    return http<T>(path, init);
  }
  return httpWithSession<T>(path, sessionId, init);
}

/**
 * Legacy SmartBookNote view-model plus the R23 `syncVersion`. Deleting or
 * tombstoning a note sends the stored version; a trailing writer gets
 * `deleted: false` back and must refresh instead of silently failing.
 */
export interface LegacySmartBookNote extends SmartBookNote {
  syncVersion: number;
}

/** Map the R23 StudentNote row onto the legacy SmartBookNote view-model. */
function toLegacySmartBookNote(note: StudentNote): LegacySmartBookNote {
  return {
    id: note.id,
    bookId: note.bookId ?? "",
    studentId: note.studentId,
    chapterId: note.chapterId,
    pageNumber: note.pageNumber,
    type: note.type,
    title: note.title || "",
    content: note.content || null,
    canvasData: note.canvasData,
    canvasImageUrl: null,
    sourceMessageId: note.entryId,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    syncVersion: note.syncVersion
  };
}

/** Legacy create body -> R23 create input (title stays optional). */
function toCreateStudentNoteInput(input: CreateSmartBookNoteInput): CreateStudentNoteInput {
  const { canvasImageUrl, sourceMessageId, ...rest } = input;
  return {
    type: rest.type,
    title: rest.title || undefined,
    content: rest.content ?? "",
    canvasData: rest.canvasData ?? null,
    chapterId: rest.chapterId ?? null,
    pageNumber: rest.pageNumber ?? null,
    entryId: sourceMessageId ?? null
  };
}

/** Legacy update body -> R23 update input. */
function toUpdateStudentNoteInput(input: UpdateSmartBookNoteInput): UpdateStudentNoteInput {
  const { canvasImageUrl, content, ...rest } = input;
  return {
    ...rest,
    content: content || undefined
  };
}

async function fetchPdfBlob(path: string, sessionId: string): Promise<Blob> {
  const res = await fetch(path, {
    headers: { "X-Student-Session-Id": sessionId },
    cache: "no-store"
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(data.error || data.message || `${res.status} ${res.statusText}`);
  }
  return await res.blob();
}

/**
 * Student-facing API client. It only talks to /api/student/* — it never stores
 * an API key and never calls an AI SDK directly.
 */
export const studentClient = {
  listLearningHistory: (offset = 0) => http<{ entries: Array<LearningHistoryEntry & { updatedAt: string; deletedAt: string | null }>; nextOffset: number | null }>(`/api/student/learning-history?offset=${offset}`),
  upsertLearningHistory: (entries: LearningHistoryEntry[]) => http<{ entries: Array<LearningHistoryEntry & { deletedAt: string | null }> }>("/api/student/learning-history", {
    method: "POST", body: JSON.stringify({ entries }), headers: { "Content-Type": "application/json" }
  }),
  deleteLearningHistory: (id: string, syncVersion: number) => http<{ entry: { id: string; syncVersion: number; deletedAt: string | null } }>(`/api/student/learning-history/${encodeURIComponent(id)}`, {
    method: "DELETE", body: JSON.stringify({ syncVersion }), headers: { "Content-Type": "application/json" }
  }),
  getStudentMe: () => http<StudentAuthMeResponse>("/api/student/auth/me"),

  logoutStudent: () => http<void>("/api/student/auth/logout", { method: "POST" }),

  getStudentProfile: () => http<{ profile: StudentProfile }>("/api/student/auth/profile"),

  updateStudentProfile: (body: { displayName: string; schoolName: string; gradeLevel: string }) =>
    http<{ profile: StudentProfile }>("/api/student/auth/profile", {
      method: "PATCH",
      body: JSON.stringify(body)
    }),

  getPublicSiteConfig: () => http<PublicSiteConfig>("/api/public/site-config"),

  getPublicGuestQuota: () => http<PublicGuestQuota>("/api/public/guest-quota"),

  askAsGuest: async (body: {
    question: string;
    category: GuestQuestionCategory;
    sourceType: "manual" | "image" | "file";
    providerPreference?: GuestProviderPreference;
  }, signal?: AbortSignal): Promise<GuestAskResponse> => {
    const res = await fetch("/api/public/guest-ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
      signal
    });
    const data = await res.json().catch(() => ({})) as Partial<GuestAskResponse> & { error?: string | { code?: string; message?: string } };
    if ((res.status === 429 && (data.status === "limit_reached" || data.status === "rate_limited")) || (res.status === 503 && data.status === "busy")) {
      return { ...data, requestId: data.requestId ?? "", status: data.status };
    }
    if (!res.ok) {
      const error = typeof data.error === "object" ? data.error : undefined;
      throw new StudentApiError(res.status, error?.code || (typeof data.error === "string" ? data.error : "STUDENT_API_ERROR"), data.message || error?.message || `${res.status} ${res.statusText}`);
    }
    return data as GuestAskResponse;
  },

  // Restore a saved guest answer. The recovery token is sent via a header
  // (never in the URL query string) and authorizes the restore; IP is not an
  // auth factor. This is a non-streaming JSON API.
  getSavedGuestAnswer: (requestId: string, recoveryToken: string) =>
    http<GuestAskResponse>(`/api/public/guest-ask/${encodeURIComponent(requestId)}`, {
      headers: { "x-guest-recovery-token": recoveryToken }
    }),

  sendGuestFeedback: (body: { requestId: string; helpful: boolean }) =>
    http<{ accepted: boolean }>("/api/public/guest-feedback", {
      method: "POST",
      body: JSON.stringify(body)
    }),

  listBooks: () => http<{ mode: string; books: Book[] }>("/api/student/books"),

  /**
   * Scoped RAG question for a book. Identity/scope are injected server-side
   * from the session; the browser only supplies the query. Citations in the
   * response were already validated server-side and are safe to render.
   */
  askBookRag: async (bookId: string, body: { query: string; conversationId?: string }, signal?: AbortSignal): Promise<BookRagAnswer> => {
    const res = await fetch(`/api/student/books/${encodeURIComponent(bookId)}/rag-ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
      signal
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const envelope = (data.error && typeof data.error === "object" ? data.error : {}) as { code?: unknown; message?: unknown };
      const code = typeof envelope.code === "string"
        ? envelope.code
        : typeof data.error === "string" ? data.error : "STUDENT_API_ERROR";
      const message = typeof envelope.message === "string" ? envelope.message : `${res.status} ${res.statusText}`;
      throw new StudentApiError(res.status, code, message);
    }
    return data as unknown as BookRagAnswer;
  },

  getBook: (bookId: string) => http<{ book: BookDetail }>(`/api/student/books/${bookId}`),

  getOutline: (bookId: string) =>
    http<ReaderOutlineResponse>(`/api/student/books/${bookId}/outline`),

  getContents: (bookId: string) =>
    http<{ contents: BookContent[] }>(`/api/student/books/${bookId}/contents`),

  ensureBookSession: (bookId: string, sessionId?: string | null) =>
    http<{ sessionId: string }>(`/api/student/books/${bookId}/session`, {
      method: "POST",
      body: JSON.stringify(sessionId ? { sessionId } : {})
    }),

  getProtectedPdfBlob: (bookId: string, fileId: string, sessionId: string) =>
    fetchPdfBlob(`/api/student/books/${bookId}/files/${fileId}/pdf-view`, sessionId),

  sendBookChat: (
    bookId: string,
    body: { message: string; sessionId?: string; chapterId?: string }
  ) =>
    http<ChatResponse>(`/api/student/books/${bookId}/chat`, {
      method: "POST",
      body: JSON.stringify(body)
    }),

  getBookChatSession: (bookId: string, sessionId: string) =>
    http<{ sessionId: string; messages: ChatMessage[] }>(
      `/api/student/books/${bookId}/chat-sessions/${sessionId}`
    ),

  getAppearanceSettings: () =>
    http<{ settings: AppearanceSettings }>("/api/appearance-settings"),

  listQuestions: (view: QuestionView, topic: string, offset: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ view, offset: String(offset) });
    if (topic) params.set("topic", topic);
    return http<QuestionFeed>(`/api/student/questions?${params}`, { signal });
  },
  createQuestion: (input: CreateQuestionInput) =>
    http<{ id: string }>("/api/student/questions", { method: "POST", body: JSON.stringify(input) }),
  questionFromNote: (noteId: string) =>
    http<{ id: string }>(`/api/student/questions/from-note/${encodeURIComponent(noteId)}`, { method: "POST" }),
  listQuestionAnswers: (id: string, offset: number) =>
    http<{ answers: QuestionAnswer[]; nextOffset: number | null }>(
      `/api/student/questions/${encodeURIComponent(id)}/answers?offset=${offset}`
    ),
  saveQuestionAnswer: (id: string, input: QuestionAnswerInput) =>
    http<{ saved: true }>(`/api/student/questions/${encodeURIComponent(id)}/answer`, {
      method: "PUT", body: JSON.stringify(input)
    }),
  saveQuestionToNotes: (id: string, answerId: string) =>
    http<{ note: StudentNote }>(`/api/student/questions/${encodeURIComponent(id)}/note`, {
      method: "POST", body: JSON.stringify({ answerId })
    }),

  // ---- Student notes (/api/student/notes, R23 contract) ------------------
  // `tag` and `q` (R24) mirror the server's studentNotesQuerySchema: a tag chip
  // filter and a keyword search across title/content/tags.
  listStudentNotes: (params?: { bookId?: string; offset?: number; limit?: number; includeDeleted?: boolean; tag?: string; q?: string }) => {
    const search = new URLSearchParams();
    if (params?.bookId) search.set("bookId", params.bookId);
    if (params?.offset != null) search.set("offset", String(params.offset));
    if (params?.limit != null) search.set("limit", String(params.limit));
    if (params?.includeDeleted) search.set("includeDeleted", "1");
    if (params?.tag) search.set("tag", params.tag);
    if (params?.q) search.set("q", params.q);
    const suffix = search.toString() ? `?${search}` : "";
    return http<{ notes: StudentNote[]; nextOffset: number | null }>(`/api/student/notes${suffix}`);
  },

  createStudentNote: (input: CreateStudentNoteInput) =>
    http<{ note: StudentNote }>("/api/student/notes", {
      method: "POST",
      body: JSON.stringify(input)
    }),

  updateStudentNote: (noteId: string, input: UpdateStudentNoteInput) =>
    http<{ note: StudentNote }>(`/api/student/notes/${encodeURIComponent(noteId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    }),

  deleteStudentNote: (noteId: string, syncVersion: number) =>
    http<{ deleted: boolean; note: StudentNote }>(
      `/api/student/notes/${encodeURIComponent(noteId)}?syncVersion=${syncVersion}`,
      { method: "DELETE" }
    ),

  createNoteFromHistory: (input: CreateStudentNoteFromHistoryInput) =>
    http<{ note: StudentNote }>("/api/student/notes/from-history", {
      method: "POST",
      body: JSON.stringify(input)
    }),

  /**
   * Phase 2 platform-AI proxy (R24): `POST /api/student/ai-ask`. The server
   * picks the model, writes the answer to learning history and returns
   * `{ entryId, answer }`; the browser never sees an API key. A 429 comes back
   * as a StudentApiError the caller renders as a cooldown notice.
   */
  askStudentAi: (input: StudentAiAskInput) =>
    http<StudentAiAskResponse>("/api/student/ai-ask", {
      method: "POST",
      body: JSON.stringify(input)
    }),

  // ---- Smart Notes (legacy shape, backed by /api/student/notes) ----------
  listNotes: (bookId: string) =>
    studentClient.listStudentNotes({ bookId }).then((r) => ({
      notes: r.notes.map(toLegacySmartBookNote)
    })),

  createNote: (bookId: string, input: CreateSmartBookNoteInput) =>
    studentClient.createStudentNote({ ...toCreateStudentNoteInput(input), bookId }).then((r) => ({
      note: toLegacySmartBookNote(r.note)
    })),

  updateNote: (_bookId: string, noteId: string, input: UpdateSmartBookNoteInput) =>
    studentClient.updateStudentNote(noteId, toUpdateStudentNoteInput(input)).then((r) => ({
      note: toLegacySmartBookNote(r.note)
    })),

  // `syncVersion` is required: the caller must send the version it last saw
  // (which also carries the deleted flag and the freshest row back).
  deleteNote: (_bookId: string, noteId: string, syncVersion: number) =>
    studentClient.deleteStudentNote(noteId, syncVersion).then((r) => ({
      deleted: r.deleted,
      note: toLegacySmartBookNote(r.note)
    })),

  getBookProgressSummary: (bookId: string, sessionId: string) =>
    httpWithSession<ReaderProgressSummary>(`/api/student/books/${bookId}/progress-summary`, sessionId),

  saveBookProgress: (bookId: string, payload: SaveReaderProgressPayload, sessionId: string) =>
    httpWithSession<ReaderProgressSummary>(
      `/api/student/books/${bookId}/progress`,
      sessionId,
      {
        method: "POST",
        body: JSON.stringify(payload)
      }
    ),

  completeReaderAction: (bookId: string, payload: CompleteReaderActionPayload, sessionId: string) =>
    httpWithSession<ReaderProgressSummary>(
      `/api/student/books/${bookId}/reader-actions/complete`,
      sessionId,
      {
        method: "POST",
        body: JSON.stringify(payload)
      }
    ),

  getKnowledgePoints: (
    bookId: string,
    params?: KnowledgePointsQuery,
    sessionId?: string
  ) => {
    const search = new URLSearchParams();
    if (params?.chapterId?.trim()) {
      search.set("chapterId", params.chapterId.trim());
    }
    const suffix = search.toString() ? `?${search}` : "";
    return httpWithOptionalSession<{
      bookId: string;
      chapterId?: string | null;
      points: KnowledgePoint[];
      completedPointsCount: number;
    }>(
      `/api/student/books/${bookId}/knowledge-points${suffix}`,
      sessionId
    );
  },

  getChapterKnowledgePoints: (bookId: string, chapterId: string, sessionId?: string) =>
    httpWithOptionalSession<{
      bookId: string;
      chapterId: string;
      points: KnowledgePoint[];
      completedPointsCount: number;
    }>(`/api/student/books/${bookId}/chapters/${chapterId}/knowledge-points`, sessionId),

  getKnowledgePoint: (bookId: string, pointId: string, sessionId?: string) =>
    httpWithOptionalSession<{
      bookId: string;
      point: KnowledgePoint;
    }>(`/api/student/books/${bookId}/knowledge-points/${pointId}`, sessionId),

  completeKnowledgePoint: (bookId: string, pointId: string, sessionId: string) =>
    httpWithSession<{
      bookId: string;
      point: KnowledgePoint;
      completedPointsCount: number;
    }>(`/api/student/books/${bookId}/knowledge-points/${pointId}/complete`, sessionId, {
      method: "POST",
      body: "{}"
    })
};
