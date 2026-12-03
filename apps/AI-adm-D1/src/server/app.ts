import { createGuestUsageStore } from "./guest-usage-store";
import { createStudentBooksRouter, type ReaderProgressEventType, type ReaderProgressEvent } from "./student-books-router";
import { createAiEvaluationsRouter } from "./ai-evaluations-router";
import { failValidation } from "./validation-error";
import { bookPromptBuilders } from "./book-core-ai";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  createStudentAuthService,
  resolveStudentAuthConfig
} from "@ai-smartbook/auth/server";
import {
  resolveClientIp,
  createStudentAuthRouter,
  createStudentSessionMiddleware,
  createStudentLearningHistoryRouter,
  oversizeJsonBodyHandler,
  invalidJsonBodyHandler,
  apiNotFoundHandler,
  MAX_LEARNING_HISTORY_BODY_BYTES
} from "@ai-smartbook/auth/express";
import multer from "multer";
import { z } from "zod";
import { AiProviderIdentityConflictError } from "@ai-smartbook/db";
import type { Repositories } from "@ai-smartbook/db";
import {
  AiGatewayError,
  redactSensitiveText,
  selectGuestSystemPrompt,
  classifyCredentialVerification,
  healthForCredentialVerification,
  validateCredentialActivation,
  validateQwenEndpoint,
  buildStudentAnswer,
  publicStudentAnswer,
  type ProviderBillingMode,
  type StoredCredentialUsageScope,
} from "@ai-smartbook/ai";
import {
  hmacVisitorIp,
  generateRecoveryToken,
  digestRecoveryToken
} from "@ai-smartbook/ai/server";
import { makeAnalyticsService, todayTaipei } from "./ai/analytics-service";
import {
  adminCredentialsMatch,
  adminLocalDevLoginMatch,
  clearAdminSessionCookies,
  createAdminLoginThrottle,
  createAdminSessionSecrets,
  digestAdminSecret,
  resolveAdminAuthConfig,
  setAdminSessionCookies
} from "./ai/admin-auth";
import { createAdminOriginMiddleware } from "./ai/admin-origin";
import { adminActorId, createAdminRouteBoundary } from "./admin-route-boundary";
import { createExamSnapshotRouter } from "./exam-snapshot/admin-router";
import { createBooksRouter } from "./books-router";
import { createStudentPasscodesRouter } from "./student-passcodes-router";
import { createAccountsRouter } from "./accounts-router";
import { createLearningHistoryRouter } from "./learning-history-router";
import { createQuestionAnalyticsRouter } from "./question-analytics-router";
import { createStudentQuestionsRouter } from "./student-questions-router";
import { makeEvaluationService } from "./ai/evaluation-service";
import { makeLiveEvaluationService } from "./ai/live-evaluation-service";
import { makeEvaluationGovernanceService } from "./ai/evaluation-governance-service";
import { PilotServiceError, makePilotService } from "./ai/pilot-service";
import { createAiAnalyticsRouter } from "./ai-analytics-router";
import {
  createAiBudgetPolicyInputSchema,
  updateAiBudgetPolicyInputSchema,
  upsertAiProviderConfigInputSchema,
  createAiCredentialInputSchema,
  updateAiCredentialInputSchema,
  createAiCredentialModelQuotaInputSchema,
  updateAiCredentialModelQuotaInputSchema,
  createAiTokenPoolInputSchema,
  updateAiTokenPoolInputSchema,
  upsertAiLogicalModelInputSchema,
  updateAiLogicalModelInputSchema,
  updateAiModelDailyLimitInputSchema
} from "@ai-smartbook/schema";
import { decryptCredential, encryptCredential, credentialFingerprint, maskCredential } from "./ai/credential-crypto";
import { CredentialBackedProvider, defaultModelForManagedProvider } from "./ai/credential-provider";
import {
  parsePdfToContents,
  getChapterPreviewApplyStatus,
  flattenReaderOutline,
  type BookCoreContext,
  type BookRepositories
} from "@ai-smartbook/book-core";
import {
  readerTocInputNodeSchema,
  readerTocFileSchema,
  appearanceSettingsSchema,
  appearanceSettingsUpdateSchema,
  pdfJsonIndexSchema,
  DEFAULT_APPEARANCE,
  DEFAULT_SITE_CONFIG,
  publicSiteConfigSchema,
  guestAnswerContentSchema,
  siteConfigSchema,
  siteConfigUpdateSchema,
  type AiJobType,
  type BookFile,
  type BookAiJob,
  type ChapterPreviewRow,
  type ChatSession,
  type ReaderOutlineNode,
  type ReaderTocInputNode,
  type ReaderTocImportPayload,
  type PdfJsonIndex,
  type StoredJsonIndexSummary
} from "@ai-smartbook/schema";

export interface AdminAppDependencies {
  env: NodeJS.ProcessEnv;
  repos: Repositories;
  ai: BookCoreContext["ai"];
  aiGateway: import("@ai-smartbook/ai").AiGateway;
  gatewayConfig: import("@ai-smartbook/ai").GatewayEnvConfig;
  guestAskIpHmacSecret: string;
  guestAskRetentionDays: number;
  analytics: ReturnType<typeof makeAnalyticsService>;
  evaluationService: ReturnType<typeof makeEvaluationService>;
  liveEvaluationService: ReturnType<typeof makeLiveEvaluationService>;
  evaluationGovernanceService: ReturnType<typeof makeEvaluationGovernanceService>;
  pilotService: ReturnType<typeof makePilotService>;
  uploadRoot: string;
  appearanceUploadDir: string;
}

export function createAdminApp(dependencies: AdminAppDependencies, guestUsageByIp = createGuestUsageStore(), guestDayKey = todayTaipei): express.Express {
  const {
    env,
    repos,
    ai,
    aiGateway,
    guestAskIpHmacSecret,
    guestAskRetentionDays,
    analytics,
    evaluationService,
    liveEvaluationService,
    evaluationGovernanceService,
    pilotService,
    uploadRoot,
    appearanceUploadDir
  } = dependencies;
  if (env.TRUST_PROXY !== undefined) console.warn("TRUST_PROXY is no longer used for client IP resolution; only loopback Cloudflare headers are trusted.");
  const bookRepos: BookRepositories = repos;
  const ctx: BookCoreContext = { repos: bookRepos, ai, prompts: bookPromptBuilders };
  const studentAuthConfig = resolveStudentAuthConfig(env);
  const studentAuth = createStudentAuthService(studentAuthConfig, {
    passcodes: repos.studentPasscodes,
    users: repos.studentUsers,
    sessions: repos.studentSessions,
    oauthStates: repos.studentOAuthStates
  });

  try {
    const { deleted } = repos.guestAskAnswers.cleanupExpired(new Date().toISOString());
    if (deleted > 0) console.log(`[guest-ask] startup cleanup removed ${deleted} expired answer(s)`);
  } catch (err) {
    console.warn("[guest-ask] startup cleanup failed", err instanceof Error ? err.message : err);
  }
  if (env.AI_EVALUATION_SCHEDULER_ENABLED === "true") {
    const timer = setInterval(() => { void evaluationGovernanceService.runDue(new Date(), "scheduler"); }, 60_000);
    timer.unref();
  }

  const UPLOAD_ROOT = uploadRoot;
const JSON_INDEX_ROLE = "json_index" as const;
const READER_TOC_ROLE = "reader_toc" as const;
const READER_TOC_SCHEMA_VERSION = "smartbook-reader-toc-v1";
const READER_TOC_SOURCE = "manual_admin_import" as const;
const READER_PROGRESS_SETTING_PREFIX = "reader-progress-v1";
const READER_PROGRESS_SOURCE_DEFAULT = "reader_toolbar";
const READER_KNOWLEDGE_SETTING_PREFIX = "reader-knowledge-v1";
const READER_KNOWLEDGE_DEFAULT_SUMMARY = "本章重點待整理";

type ReaderProgressState = {
  currentPage: number | null;
  currentChapterId: string | null;
  completedPages: number[];
  completedChapters: string[];
  updatedAt: string | null;
  lastEventType: ReaderProgressEventType | null;
};

type ReaderProgressSummary = {
  bookId: string;
  currentPage: number | null;
  currentChapterId: string | null;
  completedPagesCount: number;
  completedChapterIds: string[];
  completionPercentage: number | null;
  updatedAt: string | null;
};

type KnowledgePoint = {
  id: string;
  chapterId: string;
  title: string;
  summary: string;
  sourcePageStart: number | null;
  sourcePageEnd: number | null;
  importance: "low" | "medium" | "high";
  difficulty: "basic" | "intermediate" | "advanced";
  status: "available" | "completed";
};

type KnowledgePointState = {
  completedPointIds: string[];
  updatedAt: string | null;
};

type KnowledgePointListResponse = {
  bookId: string;
  chapterId?: string | null;
  points: KnowledgePoint[];
  completedPointsCount: number;
};

function decodeUploadFileName(name: string): string {
  try {
    const decoded = Buffer.from(name, "latin1").toString("utf8");

    if (decoded.includes("\uFFFD")) return name;
    if (/[一-鿿ぁ-ゟ゠-ヿ]/u.test(decoded)) return decoded;
    if (!/[^\x00-\x7F]/.test(name) && /[^\x00-\x7F]/.test(decoded)) return decoded;

    return name;
  } catch {
    return name;
  }
}

function sanitizeUploadFileName(name: string): string {
  const normalized = decodeUploadFileName(name).normalize("NFC");
  const safe = normalized
    .replace(/[\/\\]/g, "_")
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\p{Pd}.\s()（）[\]【】]+/gu, "_")
    .replace(/\s+/g, " ")
    .trim();

  return safe || "upload.pdf";
}

const BOOK_UPLOAD_LIMIT = 25 * 1024 * 1024;
const BOOK_UPLOAD_PENDING_DIR = resolve(UPLOAD_ROOT, ".pending");

function removeUncommittedUpload(path: string | undefined): void {
  if (!path) return;
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // A cleanup fault is operationally visible without disclosing file paths.
    console.warn("[upload] failed to remove uncommitted file");
  }
}

function writeNewUploadFile(path: string, contents: Buffer | string): void {
  let created = false;
  try {
    const fd = openSync(path, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // Never delete a pre-existing file if exclusive creation failed.
    if (created) removeUncommittedUpload(path);
    throw error;
  }
}

const storage = multer.diskStorage({
  destination(_req, _file, cb) {
    const dir = BOOK_UPLOAD_PENDING_DIR;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(_req, file, cb) {
    const safe = sanitizeUploadFileName(file.originalname);
    cb(null, `${randomUUID()}_${safe}`);
  }
});
// Busboy can signal its limit at equality, so allow one extra byte and reject
// sizes above the public 25 MiB boundary after Multer has finished.
const upload = multer({ storage, limits: { fileSize: BOOK_UPLOAD_LIMIT + 1, files: 1, fields: 20, parts: 22 } });

class UnsupportedUploadMediaError extends Error {}

// ---- Appearance image uploads (logo / banner icon) -----------------------
// Stored under a gitignored uploads dir and served read-only via /api/uploads.
const APPEARANCE_UPLOAD_DIR = appearanceUploadDir;
const APPEARANCE_UPLOAD_LIMIT = 2 * 1024 * 1024;
const APPEARANCE_IMAGE_TYPES = new Map<string, string>([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"]
]);
const appearanceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: APPEARANCE_UPLOAD_LIMIT + 1, files: 1, fields: 0, parts: 2 },
  fileFilter(_req, file, cb) {
    if (!APPEARANCE_IMAGE_TYPES.has(file.mimetype)) return cb(new UnsupportedUploadMediaError());
    cb(null, true);
  }
});

function matchesAppearanceSignature(mimeType: string, bytes: Buffer): boolean {
  if (mimeType === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimeType === "image/webp") return bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return false;
}

function matchesStoredRasterSignature(mimeType: string, filePath: string): boolean {
  if (!APPEARANCE_IMAGE_TYPES.has(mimeType)) return false;
  const prefix = Buffer.alloc(12);
  const fd = openSync(filePath, "r");
  try {
    const length = readSync(fd, prefix, 0, prefix.length, 0);
    return matchesAppearanceSignature(mimeType, prefix.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

const app = express();
app.use("/api/admin/question-analytics", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});


app.use("/api/student/learning-history", express.json({ limit: MAX_LEARNING_HISTORY_BODY_BYTES }));
app.use(express.json({ limit: "2mb" }));
  app.use("/api/student/auth", createStudentAuthRouter(studentAuth, studentAuthConfig));
app.get("/health/live", (_req, res) => {
  res.status(200).json({ status: "live" });
});
app.get("/health/ready", (_req, res) => {
  try {
    // A read-only repository query proves that migrations and the configured
    // database handle are usable without exposing any application data.
    repos.aiProviders.listConfigs();
    res.status(200).json({ status: "ready" });
  } catch {
    res.status(503).json({ status: "not_ready" });
  }
});
app.use("/api/admin", createAdminOriginMiddleware(env));
// Serve uploaded appearance images read-only (rides the /api proxy in both apps).
app.use("/api/uploads/appearance", (req, res, next) => {
  if (!/^\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp)$/.test(req.path)) return res.sendStatus(404);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox");
  next();
}, express.static(APPEARANCE_UPLOAD_DIR));

// Browser authentication is a revocable, HttpOnly session. Token/Bearer
// authentication remains available to CLI/internal automation through the
// same middleware, but the SPA never receives or stores the token.
const adminAuthConfig = resolveAdminAuthConfig(env);
const adminBoundary = createAdminRouteBoundary(env, repos);
const adminAuthMiddleware = adminBoundary.authenticate;
const adminCsrfMiddleware = adminBoundary.csrf;
const adminLoginThrottle = createAdminLoginThrottle();

app.get("/api/admin/auth/mode", (req, res) => {
  // Local developer login is only reported (and only usable) on loopback.
  const { ip } = resolveClientIp(req);
  const devLogin = adminAuthConfig.devLogin && ip === "127.0.0.1";
  res.setHeader("Cache-Control", "no-store");
  return res.json({
    devLogin,
    devUsername: devLogin ? adminAuthConfig.username ?? null : null
  });
});

app.post("/api/admin/auth/login", async (req, res) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const clientIp = resolveClientIp(req).ip;
  const reservation = adminLoginThrottle.reserve(clientIp || "unknown", username);
  if (!reservation.allowed) {
    repos.aiProviders.audit("admin.auth.login.throttled", "admin_session", undefined, { username: username.slice(0, 80) });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Retry-After", String(reservation.retryAfterSeconds));
    return fail(res, 429, "too many administrator login attempts");
  }

  const credentialsMatch = adminLocalDevLoginMatch(username, req.header("origin"), clientIp, adminAuthConfig)
    ? true
    : await adminCredentialsMatch(username, password, adminAuthConfig);
  reservation.finish(credentialsMatch);
  if (!credentialsMatch) {
    repos.aiProviders.audit("admin.auth.login.failed", "admin_session", undefined, { username: username.slice(0, 80) });
    res.setHeader("Cache-Control", "no-store");
    return fail(res, 401, "invalid administrator credentials");
  }

  repos.adminSessions.purgeExpired();
  const { sessionToken, csrfToken } = createAdminSessionSecrets();
  const expiresAt = new Date(Date.now() + adminAuthConfig.sessionTtlMs).toISOString();
  const session = repos.adminSessions.create({
    tokenDigest: digestAdminSecret(sessionToken),
    csrfTokenDigest: digestAdminSecret(csrfToken),
    username,
    expiresAt,
    ipAddress: clientIp,
    userAgent: req.header("user-agent") || null
  });
  setAdminSessionCookies(res, adminAuthConfig, sessionToken, csrfToken);
  repos.aiProviders.audit("admin.auth.login.succeeded", "admin_session", session.id, { username });
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ authenticated: true, user: { username } });
});

app.get("/api/admin/auth/me", adminAuthMiddleware, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  return res.json({
    authenticated: true,
    authType: req.adminAuth?.kind,
    user: req.adminAuth?.kind === "session" ? { username: req.adminAuth.username } : null
  });
});

app.post("/api/admin/auth/logout", adminAuthMiddleware, adminCsrfMiddleware, (req, res) => {
  if (req.adminAuth?.kind === "session") {
    repos.adminSessions.revokeById(req.adminAuth.id);
    repos.aiProviders.audit("admin.auth.logout", "admin_session", req.adminAuth.id);
  }
  clearAdminSessionCookies(res, adminAuthConfig);
  res.setHeader("Cache-Control", "no-store");
  return res.status(204).end();
});

// Security boundary: every current and future admin route is protected here.
// Public and student routes are mounted outside this prefix and are unaffected.
adminBoundary.protectRoutes(app);

function fail(res: Response, status: number, message: string) {
  res.status(status).json({ error: message });
}

function uploadErrorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(error);
  if (error instanceof UnsupportedUploadMediaError) return fail(res, 415, "unsupported image type");
  if (error instanceof multer.MulterError) {
    return fail(res, error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
      error.code === "LIMIT_FILE_SIZE" ? "uploaded file is too large" : "invalid multipart upload");
  }
  if (req.is("multipart/form-data") && error instanceof Error &&
      ["Unexpected end of form", "Multipart: Boundary not found"].includes(error.message)) {
    return fail(res, 400, "invalid multipart upload");
  }
  next(error);
}

function pilotServiceError(res: Response, error: unknown) {
  if (error instanceof PilotServiceError) return res.status(error.status).json({ error: error.message, code: error.code });
  return res.status(500).json({ error: "pilot request failed", code: "pilot_failed" });
}

function providerValidationFailure(res: Response, error: z.ZodError) {
  const fields = Object.fromEntries(error.issues.map((issue) => [
    issue.path.join(".") || "provider",
    "欄位格式不正確"
  ]));
  return res.status(422).json({
    error: "Provider 欄位格式不正確",
    code: "validation_error",
    fields
  });
}

function providerFailure(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ error: message, code });
}

function credentialValidationFailure(res: Response, error: z.ZodError, extraFields?: Record<string, string>) {
  const fields = Object.fromEntries(error.issues.map((issue) => [
    issue.path.join(".") || "credential",
    "欄位格式不正確"
  ]));
  return res.status(422).json({
    error: "Credential 欄位格式不正確",
    message: "Credential 欄位格式不正確",
    code: "validation_error",
    fieldErrors: { ...fields, ...extraFields }
  });
}

function credentialFailure(res: Response, status: number, code: string, message: string, fieldErrors?: Record<string, string>) {
  return res.status(status).json({
    error: message,
    message,
    code,
    ...(fieldErrors ? { fieldErrors } : {})
  });
}

function isUniqueCredentialStorageError(error: unknown): boolean {
  return error instanceof Error && /unique|constraint/i.test(error.message);
}

function isPdfBookFile(file: BookFile): boolean {
  return file.fileType === "application/pdf" || file.fileName.toLowerCase().endsWith(".pdf");
}

function isPdfUpload(fileName: string, fileType: string, filePath: string): boolean {
  if (fileType !== "application/pdf" || !fileName.toLowerCase().endsWith(".pdf")) return false;
  const signature = Buffer.alloc(5);
  const fd = openSync(filePath, "r");
  try {
    return readSync(fd, signature, 0, signature.length, 0) === signature.length && signature.toString("ascii") === "%PDF-";
  } finally {
    closeSync(fd);
  }
}

function isImageMimeType(mimeType: string): boolean {
  return /^image\//.test(mimeType);
}

function isImageFile(file: Pick<BookFile, "fileName" | "fileType">): boolean {
  return (
    isImageMimeType(file.fileType) ||
    /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(file.fileName)
  );
}

function deleteStoredBookFile(file: BookFile): void {
  if (existsSync(file.filePath)) {
    unlinkSync(file.filePath);
  }
  repos.contents.deleteByFileId(file.id);
  repos.files.delete(file.id);
}

function parseIntFromString(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function parsePageFromLabel(raw: string | null): number | null {
  if (!raw) return null;
  const match = raw.match(/\d+/);
  if (!match) return null;
  return parseIntFromString(match[0]);
}

function stripPageLabelFromTitle(rawTitle: string): { title: string; page: number | null } {
  const trimmed = rawTitle.trim();
  const prefixed = trimmed.match(/^\[\s*p\.?\s*(\d+)\s*\]\s*(.+)$/i);
  if (prefixed) {
    return { title: prefixed[2].trim(), page: parseIntFromString(prefixed[1]) };
  }

  const suffixed = trimmed.match(/^(.*?)\s+(?:\[\s*)?p\.?\s*(\d+)\s*(?:\]|\))?\s*$/i);
  if (suffixed) {
    return { title: suffixed[1].trim(), page: parseIntFromString(suffixed[2]) };
  }

  return { title: trimmed, page: null };
}

function normalizeReaderTocNode(
  raw: {
    id?: string;
    title: string;
    level?: number;
    page?: number | null;
    displayPage?: string | null;
    children?: unknown;
  },
  inheritedLevel: number,
  path: string[],
  source: ReaderOutlineNode["source"] = "manual_toc"
): ReaderOutlineNode {
  const explicitLevel =
    typeof raw.level === "number" && Number.isInteger(raw.level) && raw.level > 0 ? raw.level : undefined;
  const level = explicitLevel ?? inheritedLevel;
  const pageFromDisplay = parsePageFromLabel(raw.displayPage ?? null);
  const page = parseIntFromString(String(raw.page ?? pageFromDisplay ?? "")) ?? null;
  const children = Array.isArray(raw.children) ? raw.children : [];
  return {
    id: raw.id ?? `${source}-${path.join("-")}`,
    title: raw.title.trim(),
    level,
    page,
    pdfPage: page,
    displayPage: raw.displayPage ?? (page != null ? String(page) : null),
    children: children.map((child, index) =>
      normalizeReaderTocNode(
        child as {
          id?: string;
          title: string;
          level?: number;
          page?: number | null;
          displayPage?: string | null;
          children?: unknown;
        },
        level + 1,
        [...path, String(index + 1)],
        source
      )
    ),
    source
  };
}

function normalizeReaderTocNodes(raw: ReaderTocInputNode[]): ReaderOutlineNode[] {
  return raw
    .filter((item) => item && typeof item === "object" && typeof item.title === "string" && item.title.trim())
    .map((item, index) =>
      normalizeReaderTocNode(
        {
          id: item.id,
          title: item.title,
          level: item.level,
          page: item.page,
          displayPage: item.displayPage,
          children: item.children
        },
        1,
        [`manual-toc-root`, String(index + 1)],
        "manual_toc"
      )
    );
}

function parseReaderTocMarkdown(content: string): ReaderOutlineNode[] {
  const lines = content.replace(/\r/g, "").split("\n");
  const roots: ReaderOutlineNode[] = [];
  const stack: Array<{ level: number; node: ReaderOutlineNode }> = [];

  function add(level: number, title: string, page: number | null): ReaderOutlineNode | null {
    if (!title) return null;
    const node: ReaderOutlineNode = {
      id: `manual-toc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${roots.length + 1}`,
      title,
      level: Math.max(1, level),
      page,
      pdfPage: page,
      displayPage: page != null ? String(page) : null,
      children: [],
      source: "manual_toc"
    };

    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }

    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }

    stack.push({ level: node.level, node });
    return node;
  }

  for (const rawLine of lines) {
    const headingMatch = rawLine.match(/^(#{1,2})\s+(.*)$/);
    if (headingMatch) {
      const headingLevel = headingMatch[1].length;
      const parsed = stripPageLabelFromTitle(headingMatch[2]);
      add(headingLevel, parsed.title, parsed.page);
      continue;
    }

    const bulletMatch = rawLine.match(/^(\s*)[-*+]\s+(.*)$/);
    if (!bulletMatch) {
      continue;
    }

    const parsed = stripPageLabelFromTitle(bulletMatch[2]);
    // Bullet depth comes only from leading indentation, never from the current
    // stack top — otherwise flat sibling bullets cascade into deeper levels.
    const indent = Math.floor(bulletMatch[1].replace(/\t/g, "    ").length / 2);
    const level = 2 + indent;
    add(level, parsed.title, parsed.page);
  }

  return roots;
}

function toReaderTocInputNodes(nodes: ReaderOutlineNode[]): ReaderTocInputNode[] {
  return nodes.map((node) => ({
    id: node.id,
    title: node.title,
    level: node.level,
    page: node.page,
    displayPage: node.displayPage ?? null,
    children: toReaderTocInputNodes(node.children)
  }));
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseReaderTocImportFromPayload(
  bookId: string,
  payload: ReaderTocImportPayload
): { file: { schemaVersion: string; bookId: string; source: string; items: ReaderTocInputNode[] }; outline: ReaderOutlineNode[] } {
  if (payload.format === "markdown") {
    const outline = parseReaderTocMarkdown(payload.content);
    if (outline.length === 0) {
      throw new Error("No valid TOC entries found in markdown content.");
    }
    return {
      outline,
      file: {
        schemaVersion: READER_TOC_SCHEMA_VERSION,
        bookId,
        source: READER_TOC_SOURCE,
        items: toReaderTocInputNodes(outline)
      }
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(payload.content);
  } catch (error) {
    throw new Error("Invalid JSON content.");
  }

  if (isRecordValue(raw) && raw.schemaVersion === READER_TOC_SCHEMA_VERSION) {
    const parsed = readerTocFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw parsed.error;
    }
    if (parsed.data.bookId !== bookId) {
      throw new Error(`JSON bookId mismatch: ${parsed.data.bookId}`);
    }
    const outline = normalizeReaderTocNodes(parsed.data.items);
    if (outline.length === 0) {
      throw new Error("JSON TOC payload has no outline items.");
    }
    return {
      outline,
      file: {
        schemaVersion: parsed.data.schemaVersion,
        bookId: parsed.data.bookId,
        source: parsed.data.source,
        items: parsed.data.items
      }
    };
  }

  const fallbackItems = readerTocInputNodeSchema.array().safeParse(raw);
  if (!fallbackItems.success) {
    throw fallbackItems.error;
  }
  const outline = normalizeReaderTocNodes(fallbackItems.data);
  if (outline.length === 0) {
    throw new Error("JSON TOC payload has no outline items.");
  }
  return {
    outline,
    file: {
      schemaVersion: READER_TOC_SCHEMA_VERSION,
      bookId,
      source: READER_TOC_SOURCE,
      items: fallbackItems.data
    }
  };
}

// ---- JSON index artifacts / QA reference ---------------------------------
// Stored JSON indexes are managed `book_files` with role "json_index". The
// active QA reference is a per-book pointer in app_settings (no migration).
const jsonUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: BOOK_UPLOAD_LIMIT + 1, files: 1, fields: 0, parts: 2 } });

function qaReferenceKey(bookId: string): string {
  return `qa_reference:${bookId}`;
}
function getActiveQaReferenceId(bookId: string): string | null {
  return repos.settings.get(qaReferenceKey(bookId));
}
function setActiveQaReferenceId(bookId: string, fileId: string | null): void {
  repos.settings.set(qaReferenceKey(bookId), fileId ?? "");
}

/** Persist an index JSON to the book's upload dir and return the file path. */
function writeJsonIndexArtifact(bookId: string, baseName: string, json: PdfJsonIndex): string {
  const dir = resolve(UPLOAD_ROOT, bookId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const safe = sanitizeUploadFileName(baseName).replace(/\.json$/i, "");
  const path = resolve(dir, `${randomUUID()}_${safe || "index"}.json`);
  writeNewUploadFile(path, JSON.stringify(json, null, 2));
  return path;
}

/** Read + validate a stored JSON index file. Returns null when unparseable. */
function readStoredJsonIndex(file: BookFile, throwValidation = false): PdfJsonIndex | null {
  try {
    const parsed = pdfJsonIndexSchema.safeParse(JSON.parse(readFileSync(file.filePath, "utf8")));
    if (!parsed.success) {
      if (throwValidation) throw parsed.error;
      return null;
    }
    return parsed.data;
  } catch (error) {
    if (throwValidation && error instanceof z.ZodError) throw error;
    return null;
  }
}

function summarizeReaderToc(nodes: ReaderOutlineNode[]) {
  return { itemCount: flattenReaderOutline(nodes).length };
}

function readStoredReaderToc(file: BookFile): ReaderOutlineNode[] | null {
  if (file.role !== READER_TOC_ROLE) return null;
  try {
    const raw = JSON.parse(readFileSync(file.filePath, "utf8"));
    const parsed = readerTocFileSchema.safeParse(raw);
    if (!parsed.success) return null;
    return normalizeReaderTocNodes(parsed.data.items);
  } catch {
    return null;
  }
}

/** Persist a manual TOC JSON document as a managed book_file. */
function writeReaderTocArtifact(bookId: string, payload: { schemaVersion: string; bookId: string; source: string; items: unknown[] }) {
  const dir = resolve(UPLOAD_ROOT, bookId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `${Date.now()}_reader_toc.json`);
  writeFileSync(path, JSON.stringify(payload, null, 2), "utf8");
  return path;
}

function findLatestReaderTocFile(bookId: string): { file: BookFile | null; outline: ReaderOutlineNode[] | null } {
  const files = repos.files
    .findByBookId(bookId)
    .filter((file) => file.role === READER_TOC_ROLE)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const file of files) {
    const outline = readStoredReaderToc(file);
    if (outline) return { file, outline };
  }
  return { file: null, outline: null };
}

/** Build the lightweight admin-list summary for a stored JSON index file. */
function summarizeStoredJsonIndex(file: BookFile, activeId: string | null): StoredJsonIndexSummary {
  const index = readStoredJsonIndex(file);
  return {
    fileId: file.id,
    fileName: file.fileName,
    fileSize: file.fileSize,
    createdAt: file.createdAt,
    isActive: file.id === activeId,
    valid: index != null,
    level: index?.level ?? null,
    levelLabel: index?.levelLabel ?? null,
    itemCount: index?.itemCount ?? null,
    pageCount: index?.pageCount ?? null,
    generatedAt: index?.generatedAt ?? null,
    sourceFileId: index?.fileId ?? file.relatedFileId ?? null
  };
}

/**
 * Keyword-search the active JSON index (if any) and return a QA answer built
 * from its structured items. Returns null when there is no active index, it is
 * unparseable, or nothing matches — letting the caller fall back to content QA.
 */
function answerFromActiveJsonIndex(
  bookId: string,
  question: string
): { answer: string; matchedContentIds: string[] } | null {
  const activeId = getActiveQaReferenceId(bookId);
  if (!activeId) return null;
  const file = repos.files.findById(activeId);
  if (!file || file.bookId !== bookId || file.role !== JSON_INDEX_ROLE) return null;
  const index = readStoredJsonIndex(file);
  if (!index || index.items.length === 0) return null;

  const tokens = tokenizeQuestion(question);
  if (tokens.length === 0) return null;
  const scored = index.items
    .map((item) => {
      const text = item.text.toLowerCase();
      const score = tokens.reduce((acc, t) => acc + (text.includes(t) ? 1 : 0), 0);
      return { item, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (scored.length === 0) return null;

  return {
    answer: [
      `根據結構化索引（${index.level} / ${index.levelLabel}）找到以下相關段落：`,
      ...scored.map((s, i) => {
        const range =
          s.item.pageStart === s.item.pageEnd
            ? `P${s.item.pageStart}`
            : `P${s.item.pageStart}-${s.item.pageEnd}`;
        return `${i + 1}. (${range}) ${s.item.text}`;
      })
    ].join("\n"),
    matchedContentIds: []
  };
}

async function replaceParsedContentsForFile(file: BookFile) {
  if (!isPdfBookFile(file)) {
    throw new Error("Only PDF source documents can be parsed.");
  }

  repos.contents.deleteByFileId(file.id);
  const { contents, pageCount } = await parsePdfToContents(file.filePath, file.bookId, file.id);
  repos.contents.createMany(contents);
  repos.files.updateParseStatus(file.id, "parsed");
  return { parsed: contents.length, pageCount };
}

function normalizePreviewRowsForApply(rows: ChapterPreviewRow[]): ChapterPreviewRow[] {
  return rows.map((row, index) => {
    const normalized: ChapterPreviewRow = {
      ...row,
      suggestedTitle: row.suggestedTitle.trim() || row.originalTitle.trim() || `Chapter ${index + 1}`,
      originalTitle: row.originalTitle.trim(),
      referenceTitle: row.referenceTitle?.trim() || null,
      printedPageLabel: row.printedPageLabel?.trim() || null,
      printedPageStart: row.printedPageStart?.trim() || null,
      printedPageEnd: row.printedPageEnd?.trim() || null,
      adminNote: row.adminNote?.trim() || null
    };
    return { ...normalized, applyStatus: getChapterPreviewApplyStatus(normalized) };
  });
}

const APPEARANCE_KEY = "appearance";
const SITE_CONFIG_KEY = "site-config";

const guestAskRequestSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  category: z
    .enum(["auto", "programming", "math", "humanities", "cybersecurity", "教材問答"])
    .default("auto"),
  sourceType: z.enum(["manual", "image", "file"]).default("manual"),
  providerPreference: z.enum(["auto", "openai", "gemini", "kimi", "qwen", "zai"]).default("auto")
});

const guestFeedbackRequestSchema = z.object({
  requestId: z.string().trim().min(1).max(100),
  helpful: z.boolean()
});


/** Load appearance settings merged over defaults (never throws / never blank). */
function loadAppearance() {
  const raw = repos.settings.get(APPEARANCE_KEY);
  if (!raw) return DEFAULT_APPEARANCE;
  try {
    return appearanceSettingsSchema.parse({ ...DEFAULT_APPEARANCE, ...JSON.parse(raw) });
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

/** Load public homepage settings from the shared settings table. */
function loadSiteConfig() {
  const raw = repos.settings.get(SITE_CONFIG_KEY);
  if (!raw) return DEFAULT_SITE_CONFIG;
  try {
    return siteConfigSchema.parse({ ...DEFAULT_SITE_CONFIG, ...JSON.parse(raw) });
  } catch {
    return DEFAULT_SITE_CONFIG;
  }
}

function getPublicSiteConfig() {
  return publicSiteConfigSchema.parse(loadSiteConfig());
}

function requireAdminAccess(req: Request, res: Response): boolean {
  // Kept as a defence-in-depth guard for the newer handlers. The canonical
  // policy is the `/api/admin` middleware registered above.
  if (!req.adminAuth) {
    fail(res, 401, "admin authentication required");
    return false;
  }
  return true;
}

function guestIdentity(req: Request): string {
  return resolveClientIp(req).ip || "anonymous";
}

function guestSystemPrompt(category: string, question: string): string {
  // Graph-theory and programming questions get specialised prompts; the base
  // guest prompt applies otherwise (spec §1).
  return selectGuestSystemPrompt(question, category);
}

function guestFailureMessage(error: AiGatewayError): string {
  switch (error.failureKind) {
    case "provider_timeout":
    case "gateway_timeout":
      return "AI 回答逾時，尚未完成產生，請重新產生。";
    case "provider_rate_limit":
      return "目前 AI 使用量較高，請稍後再試。";
    case "token_length":
      return "回答內容超過目前可處理範圍，請把問題拆成較小段後再試。";
    default:
      return error.publicMessage;
  }
}

function tokenizeQuestion(question: string): string[] {
  const grams = new Set<string>();
  for (const w of question.split(/[\s,，。．.!?？！、:：;；()「」『』\[\]]+/)) {
    const t = w.trim().toLowerCase();
    if (t.length >= 2 && /[a-z0-9]/.test(t)) grams.add(t);
  }
  const cleaned = question.replace(/[\s,，。．.!?？！、:：;；()「」『』\[\]]+/g, "").toLowerCase();
  for (let i = 0; i < cleaned.length - 1; i++) {
    grams.add(cleaned.slice(i, i + 2));
  }
  return [...grams];
}

function normalizeManualQuestion(question: string): string {
  return question
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[，。．,.!?？！、:：;；()（）「」『』\[\]【】"'`]/g, "");
}

function similarityScore(input: string, candidate: string): number {
  const normalizedInput = normalizeManualQuestion(input);
  const normalizedCandidate = normalizeManualQuestion(candidate);
  if (!normalizedInput || !normalizedCandidate) return 0;
  if (normalizedInput === normalizedCandidate) return 1;
  if (
    normalizedInput.includes(normalizedCandidate) ||
    normalizedCandidate.includes(normalizedInput)
  ) {
    return 0.92;
  }

  const inputTokens = new Set(tokenizeQuestion(input));
  const candidateTokens = new Set(tokenizeQuestion(candidate));
  if (inputTokens.size === 0 || candidateTokens.size === 0) return 0;

  let overlap = 0;
  for (const token of inputTokens) {
    if (candidateTokens.has(token)) overlap += 1;
  }

  return overlap / Math.max(inputTokens.size, candidateTokens.size);
}

function findManualQaAnswer(bookId: string, question: string) {
  const manualLogs = repos.qaLogs.findManualByBookId(bookId);
  let best: { question: string; answer: string; score: number } | null = null;

  for (const log of manualLogs) {
    const score = similarityScore(question, log.question);
    if (!best || score > best.score) {
      best = { question: log.question, answer: log.answer, score };
    }
  }

  return best && best.score >= 0.72 ? best : null;
}

function keywordChat(question: string, bookId: string, chapterId?: string | null) {
  // Prefer the active structured JSON index as the QA reference; fall back to
  // content-based search when there is no active index or it has no match.
  const fromIndex = answerFromActiveJsonIndex(bookId, question);
  if (fromIndex) return fromIndex;

  const tokens = tokenizeQuestion(question);
  const all = repos.contents.findByBookId(bookId);
  // Scope to the chapter's linked content when a chapter is selected and has
  // linked content; otherwise fall back to whole-book search.
  const scoped = chapterId ? all.filter((c) => c.chapterId === chapterId) : [];
  const contents = scoped.length > 0 ? scoped : all;

  if (tokens.length === 0 || contents.length === 0) {
    return {
      answer: "目前書本內容中沒有找到明確答案，請換個關鍵字再試一次。",
      matchedContentIds: []
    };
  }

  const scored = contents
    .map((c) => {
      const text = c.contentText.toLowerCase();
      const score = tokens.reduce((acc, t) => acc + (text.includes(t) ? 1 : 0), 0);
      return { c, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  if (scored.length === 0) {
    return {
      answer: "目前書本內容中沒有找到明確答案，請換個關鍵字再試一次。",
      matchedContentIds: []
    };
  }

  return {
    answer: [
      "根據書本內容，找到以下相關段落：",
      ...scored.map((s, i) => `${i + 1}. ${s.c.contentText}`)
    ].join("\n"),
    matchedContentIds: scored.map((s) => s.c.id)
  };
}

type ClientInfo = {
  userAgent: string | null;
  browserName: string;
  browserVersion: string | null;
  osName: string;
  osVersion: string | null;
  deviceType: string;
  deviceVendor: string | null;
  deviceModel: string | null;
  ipAddress: string | null;
  ipSource: string | null;
};

function headerValue(req: Request, name: string): string {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : "";
}

/** Private/loopback/link-local IPv4 or IPv6 — never sent to external geo. */
function isPrivateIp(ip: string | null): boolean {
  if (!ip) return true;
  if (ip === "127.0.0.1" || ip.startsWith("127.")) return true;
  if (ip === "::1" || ip === "0.0.0.0" || ip === "::") return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true; // link-local
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(ip)) return true; // IPv6 ULA
  if (/^fe80:/i.test(ip)) return true; // IPv6 link-local
  return false;
}

/**
 * Human-readable location label for the admin table. We do not call any paid
 * external geolocation service: private/local IPs show a fixed label and public
 * IPs show stored geo fields when present, otherwise "Unknown".
 */
function describeIpLocation(session: ChatSession): string {
  const ip = session.lastIpAddress ?? null;
  if (!ip) return "—";
  if (isPrivateIp(ip)) return "Localhost / Private IP";
  const parts = [session.lastIpCity, session.lastIpRegion, session.lastIpCountry]
    .map((p) => (p ?? "").trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts.join(", ") : "Unknown";
}

function normalizeOs(rawPlatform: string, userAgent: string) {
  const platform = rawPlatform.replace(/"/g, "").trim().toLowerCase();
  const ua = userAgent.toLowerCase();

  if (platform.includes("ios") || /iphone|ipad|ipod/.test(ua)) {
    const match = userAgent.match(/OS (\d+(?:[_\.\d]+)?)/i);
    return { name: "iOS", version: match ? match[1].replace(/_/g, ".") : null };
  }
  if (platform.includes("android") || /android/.test(ua)) {
    const match = userAgent.match(/Android (\d+(?:\.\d+)?)/i);
    return { name: "Android", version: match ? match[1] : null };
  }
  if (platform.includes("mac") || /mac os x/.test(ua)) {
    const match = userAgent.match(/Mac OS X (\d+(?:[_\.\d]+)?)/i);
    return { name: "macOS", version: match ? match[1].replace(/_/g, ".") : null };
  }
  if (platform.includes("win") || /windows nt/.test(ua)) {
    const match = userAgent.match(/Windows NT ([0-9.]+)/i);
    return { name: "Windows", version: match ? match[1] : null };
  }
  if (platform.includes("linux") || /linux|x11/.test(ua)) {
    return { name: "Linux", version: null };
  }
  return { name: "未知", version: null };
}

function normalizeBrowser(secChUa: string, userAgent: string) {
  const ch = secChUa.toLowerCase();

  if (ch.includes("microsoft edge") || /Edg\/([0-9.]+)/.test(userAgent)) {
    return {
      name: "Edge",
      version:
        userAgent.match(/Edg\/([0-9.]+)/)?.[1] ??
        secChUa.match(/Microsoft Edge";v="([^"]+)"/i)?.[1] ??
        null
    };
  }
  if (/Firefox\/([0-9.]+)/.test(userAgent)) {
    return { name: "Firefox", version: userAgent.match(/Firefox\/([0-9.]+)/)?.[1] ?? null };
  }
  if (
    (ch.includes("google chrome") || ch.includes("chromium") || /Chrome\/([0-9.]+)/.test(userAgent)) &&
    !/Edg\/|OPR\//.test(userAgent)
  ) {
    return {
      name: "Chrome",
      version:
        userAgent.match(/Chrome\/([0-9.]+)/)?.[1] ??
        secChUa.match(/(?:Google Chrome|Chromium)";v="([^"]+)"/i)?.[1] ??
        null
    };
  }
  if (
    /Version\/([0-9.]+).+Safari\//.test(userAgent) &&
    !/Chrome\/|Chromium\/|Edg\//.test(userAgent)
  ) {
    return { name: "Safari", version: userAgent.match(/Version\/([0-9.]+)/)?.[1] ?? null };
  }
  return { name: "未知", version: null };
}

function normalizeDeviceType(rawMobile: string, userAgent: string, osName: string) {
  const mobile = rawMobile.replace(/"/g, "").trim().toLowerCase();
  const ua = userAgent.toLowerCase();

  if (/ipad|tablet/.test(ua)) return "Tablet";
  if (mobile === "?1") return /ipad|tablet/.test(ua) ? "Tablet" : "Mobile";
  if (mobile === "?0") {
    if (osName === "Android" && /tablet/.test(ua)) return "Tablet";
    return "Desktop";
  }
  if (/iphone|ipod|mobile/.test(ua)) return "Mobile";
  if (osName === "Android") return /mobile/.test(ua) ? "Mobile" : "Tablet";
  if (osName === "Windows" || osName === "macOS" || osName === "Linux") return "Desktop";
  return "未知";
}

function detectDeviceModel(userAgent: string, osName: string) {
  if (osName === "iOS") {
    if (/iPad/i.test(userAgent)) return { vendor: "Apple", model: "iPad" };
    if (/iPhone/i.test(userAgent)) return { vendor: "Apple", model: "iPhone" };
  }
  const androidMatch = userAgent.match(/Android [^;)]*;\s*([^;)]+?)\s+Build\//i);
  if (androidMatch) {
    return { vendor: null, model: androidMatch[1].trim() || null };
  }
  return { vendor: null, model: null };
}

function parseClientInfo(req: Request): ClientInfo {
  const userAgent = headerValue(req, "user-agent").trim();
  const secChUa = headerValue(req, "sec-ch-ua");
  const secChUaPlatform = headerValue(req, "sec-ch-ua-platform");
  const secChUaMobile = headerValue(req, "sec-ch-ua-mobile");

  const os = normalizeOs(secChUaPlatform, userAgent);
  const browser = normalizeBrowser(secChUa, userAgent);
  const deviceType = normalizeDeviceType(secChUaMobile, userAgent, os.name);
  const device = detectDeviceModel(userAgent, os.name);
  const resolvedIp = resolveClientIp(req);

  return {
    userAgent: userAgent || null,
    browserName: browser.name,
    browserVersion: browser.version,
    osName: os.name,
    osVersion: os.version,
    deviceType,
    deviceVendor: device.vendor,
    deviceModel: device.model,
    ipAddress: resolvedIp.ip,
    ipSource: resolvedIp.source
  };
}

function enrichSessionClientInfo(existing: ChatSession | null, next: ClientInfo) {
  const keep = (current?: string | null, incoming?: string | null) =>
    incoming && incoming !== "未知" ? incoming : current ?? null;
  return {
    lastSeenAt: new Date().toISOString(),
    userAgent: keep(existing?.userAgent, next.userAgent),
    osName: keep(existing?.osName, next.osName) ?? "未知",
    osVersion: keep(existing?.osVersion, next.osVersion),
    browserName: keep(existing?.browserName, next.browserName) ?? "未知",
    browserVersion: keep(existing?.browserVersion, next.browserVersion),
    deviceType: keep(existing?.deviceType, next.deviceType) ?? "未知",
    deviceVendor: keep(existing?.deviceVendor, next.deviceVendor),
    deviceModel: keep(existing?.deviceModel, next.deviceModel),
    // Always refresh the IP to the latest request; keep prior geo (we do not
    // resolve geo yet, so these stay null unless a GeoIP provider is added).
    lastIpAddress: next.ipAddress ?? existing?.lastIpAddress ?? null,
    lastIpCountry: existing?.lastIpCountry ?? null,
    lastIpRegion: existing?.lastIpRegion ?? null,
    lastIpCity: existing?.lastIpCity ?? null,
    lastIpSource: next.ipSource ?? existing?.lastIpSource ?? null
  };
}

function findPublishedBook(bookId: string) {
  const book = repos.books.findById(bookId);
  if (!book || book.status !== "published") return null;
  return book;
}

function findPrimaryPdfSourceFile(bookId: string): BookFile | null {
  return (
    repos.files
      .findByBookId(bookId)
      .find((file) => file.role === "source_document" && isPdfBookFile(file)) ?? null
  );
}

function toPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function dedupeSortedNumbers(values: Array<number | null | undefined>): number[] {
  const set = new Set<number>();
  for (const value of values) {
    const n = toPositiveInt(value);
    if (n !== null) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

function distinctStringValues(values: Array<string | null | undefined>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) set.add(trimmed);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function progressSettingKey(bookId: string, sessionId: string) {
  return `${READER_PROGRESS_SETTING_PREFIX}:${bookId}:${sessionId}`;
}

function knowledgeSettingKey(bookId: string, sessionId: string) {
  return `${READER_KNOWLEDGE_SETTING_PREFIX}:${bookId}:${sessionId}`;
}

function readKnowledgePointState(bookId: string, sessionId: string): KnowledgePointState {
  const raw = repos.settings.get(knowledgeSettingKey(bookId, sessionId));
  if (!raw) {
    return {
      completedPointIds: [],
      updatedAt: null
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<KnowledgePointState>;
    return {
      completedPointIds: distinctStringValues(Array.isArray(parsed.completedPointIds) ? parsed.completedPointIds : []),
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt.trim() ? parsed.updatedAt : null
    };
  } catch {
    return {
      completedPointIds: [],
      updatedAt: null
    };
  }
}

function writeKnowledgePointState(bookId: string, sessionId: string, state: KnowledgePointState): void {
  repos.settings.set(knowledgeSettingKey(bookId, sessionId), JSON.stringify(state));
}

function buildKnowledgePointsForBook(bookId: string): KnowledgePoint[] {
  return repos.chapters.findByBookId(bookId).map((chapter) => ({
    id: `kp_${chapter.id}`,
    chapterId: chapter.id,
    title: chapter.title,
    summary: chapter.summary?.trim() || READER_KNOWLEDGE_DEFAULT_SUMMARY,
    sourcePageStart: chapter.pageStart ?? null,
    sourcePageEnd: chapter.pageEnd ?? null,
    importance: "medium",
    difficulty: "basic",
    status: "available"
  }));
}

function enrichKnowledgePointWithCompletion(
  point: Omit<KnowledgePoint, "status">,
  completedPointIds: string[]
): KnowledgePoint {
  return {
    ...point,
    status: completedPointIds.includes(point.id) ? "completed" : "available"
  };
}

function getKnowledgePointsForBook(
  bookId: string,
  sessionId: string,
  chapterId?: string | null
): KnowledgePointListResponse {
  const all = buildKnowledgePointsForBook(bookId);
  const target = chapterId ? all.filter((point) => point.chapterId === chapterId) : all;
  const state = readKnowledgePointState(bookId, sessionId);
  const points = target.map((point) =>
    enrichKnowledgePointWithCompletion(point, state.completedPointIds)
  );
  return {
    bookId,
    chapterId: chapterId ?? null,
    points,
    completedPointsCount: points.filter((point) => point.status === "completed").length
  };
}

function getKnowledgePointById(bookId: string, pointId: string): KnowledgePoint | null {
  const all = buildKnowledgePointsForBook(bookId);
  const point = all.find((item) => item.id === pointId);
  return point ?? null;
}

function readReaderProgressState(bookId: string, sessionId: string): ReaderProgressState {
  const raw = repos.settings.get(progressSettingKey(bookId, sessionId));
  if (!raw) {
    return {
      currentPage: null,
      currentChapterId: null,
      completedPages: [],
      completedChapters: [],
      updatedAt: null,
      lastEventType: null
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ReaderProgressState>;
    return {
      currentPage: toPositiveInt(parsed.currentPage),
      currentChapterId:
        typeof parsed.currentChapterId === "string" && parsed.currentChapterId.trim()
          ? parsed.currentChapterId.trim()
          : null,
      completedPages: dedupeSortedNumbers(Array.isArray(parsed.completedPages) ? parsed.completedPages : []),
      completedChapters: distinctStringValues(Array.isArray(parsed.completedChapters) ? parsed.completedChapters : []),
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt.trim() ? parsed.updatedAt : null,
      lastEventType:
        parsed.lastEventType === "page_view" ||
        parsed.lastEventType === "page_complete" ||
        parsed.lastEventType === "chapter_complete" ||
        parsed.lastEventType === "note_captured"
          ? parsed.lastEventType
          : null
    };
  } catch {
    return {
      currentPage: null,
      currentChapterId: null,
      completedPages: [],
      completedChapters: [],
      updatedAt: null,
      lastEventType: null
    };
  }
}

function writeReaderProgressState(bookId: string, sessionId: string, state: ReaderProgressState): void {
  repos.settings.set(progressSettingKey(bookId, sessionId), JSON.stringify(state));
}

function getChapterByIdOrNull(bookId: string, chapterId: string | null): { id: string } | null {
  if (!chapterId) return null;
  const chapter = repos.chapters.findById(chapterId);
  return chapter && chapter.bookId === bookId ? { id: chapter.id } : null;
}

function inferChapterByPage(bookId: string, page: number | null): string | null {
  if (!page) return null;
  for (const chapter of repos.chapters.findByBookId(bookId)) {
    if (!chapter.pageStart || !chapter.pageEnd) continue;
    if (page >= chapter.pageStart && page <= chapter.pageEnd) return chapter.id;
  }
  return null;
}

function markCompletedPages(state: ReaderProgressState, pages: number[]): ReaderProgressState {
  return {
    ...state,
    completedPages: dedupeSortedNumbers([...state.completedPages, ...pages]),
    updatedAt: new Date().toISOString()
  };
}

function markChapterComplete(
  bookId: string,
  state: ReaderProgressState,
  chapterId: string,
  currentPage: number | null
): ReaderProgressState {
  const chapter = repos.chapters.findById(chapterId);
  if (!chapter || chapter.bookId !== bookId) return state;
  const nextChapters = distinctStringValues([...state.completedChapters, chapter.id]);
  const completedPages = [...state.completedPages];

  if (typeof chapter.pageStart === "number" && typeof chapter.pageEnd === "number") {
    const start = Math.max(1, Math.min(chapter.pageStart, chapter.pageEnd));
    const end = Math.max(chapter.pageStart, chapter.pageEnd);
    for (let page = start; page <= end; page += 1) {
      completedPages.push(page);
    }
  }

  return {
    ...state,
    currentChapterId: chapter.id,
    currentPage: currentPage || state.currentPage,
    completedPages: dedupeSortedNumbers(completedPages),
    completedChapters: nextChapters,
    updatedAt: new Date().toISOString()
  };
}

function estimateTotalPages(bookId: string): number | null {
  const pages = repos.contents
    .findByBookId(bookId)
    .map((c) => c.pageNumber)
    .map(toPositiveInt)
    .filter((p): p is number => p !== null);

  const chapterEnds = repos
    .chapters
    .findByBookId(bookId)
    .map((c) => toPositiveInt(c.pageEnd))
    .filter((p): p is number => p !== null);

  const all = [...pages, ...chapterEnds];
  if (all.length === 0) return null;
  return Math.max(...all);
}

function summarizeReaderProgress(book: { id: string }, sessionId: string): ReaderProgressSummary {
  const state = readReaderProgressState(book.id, sessionId);
  const completedCount = state.completedPages.length;
  const inferredChapter = state.currentPage ? inferChapterByPage(book.id, state.currentPage) : null;
  const currentChapterId = state.currentChapterId || inferredChapter;
  const totalPages = estimateTotalPages(book.id);
  const completionPercentage =
    totalPages && totalPages > 0 ? Math.round((completedCount / totalPages) * 100) : null;

  return {
    bookId: book.id,
    currentPage: state.currentPage,
    currentChapterId,
    completedPagesCount: completedCount,
    completedChapterIds: state.completedChapters,
    completionPercentage,
    updatedAt: state.updatedAt
  };
}

function applyReaderProgressEvent(
  book: { id: string },
  state: ReaderProgressState,
  event: ReaderProgressEvent
): ReaderProgressState {
  const chapter = getChapterByIdOrNull(book.id, event.chapterId || null);
  if (event.eventType === "chapter_complete" && !chapter) {
    return state;
  }

  const next: ReaderProgressState = {
    ...state,
    currentPage: toPositiveInt(event.page) ?? state.currentPage,
    currentChapterId: chapter ? chapter.id : state.currentChapterId,
    lastEventType: event.eventType,
    updatedAt: new Date().toISOString()
  };

  if (next.currentPage != null && !next.currentChapterId) {
    next.currentChapterId = inferChapterByPage(book.id, next.currentPage);
  }

  if (event.eventType === "page_complete" && next.currentPage != null) {
    return markCompletedPages(next, [next.currentPage]);
  }

  if (event.eventType === "note_captured" && next.currentPage != null) {
    return markCompletedPages(next, [next.currentPage]);
  }

  if (event.eventType === "chapter_complete" && chapter) {
    return markChapterComplete(book.id, next, chapter.id, next.currentPage);
  }

  return next;
}

function resolveStudentSessionId(req: Request): string | null {
  return headerValue(req, "x-student-session-id").trim() || null;
}

function resolveStudentSession(
  req: Request,
  res: Response,
  bookId: string,
  options: { allowCreate: boolean; title?: string; sessionIdOverride?: string | null; requireSessionHeader?: boolean }
): { session: ChatSession; clientInfo: ClientInfo } | null {
  const sessionId = options.sessionIdOverride?.trim() || resolveStudentSessionId(req);
  const existingSession = sessionId ? repos.chat.findSessionById(sessionId) : null;
  // Sessions are personal. A session owned by another student (or a legacy row
  // with no owner) is reported as missing rather than forbidden, so a caller
  // cannot probe which ids exist.
  const studentId = req.studentAuth?.user.id ?? null;

  if (sessionId && !existingSession) {
    fail(res, 401, "invalid session");
    return null;
  }
  if (existingSession && (!studentId || existingSession.userId !== studentId)) {
    fail(res, 404, "session not found");
    return null;
  }
  if (existingSession && existingSession.bookId !== bookId) {
    fail(res, 403, "session is not allowed to access this book");
    return null;
  }
  if (rejectIfBlocked(req, res, existingSession)) return null;

  const clientInfo = parseClientInfo(req);
  if (!existingSession) {
    if (!options.allowCreate) {
      if (options.requireSessionHeader) {
        fail(res, 401, "x-student-session-id is required");
        return null;
      }
      fail(res, 401, "student session is required");
      return null;
    }
    const created = repos.chat.createSession({
      bookId,
      userId: studentId,
      title: options.title ?? "Reader session",
      ...enrichSessionClientInfo(null, clientInfo)
    });
    return { session: created, clientInfo };
  }

  const updated =
    repos.chat.updateSessionClientInfo(
      existingSession.id,
      enrichSessionClientInfo(existingSession, clientInfo)
    ) ?? existingSession;
  return { session: updated, clientInfo };
}

interface ManualQaItem {
  question: string;
  answer: string;
}

function normalizeQaLabel(line: string): string {
  return line
    .replace(/^[#*\-\s>]+/, "")
    .replace(/\*\*/g, "")
    .trim();
}

function parseManualQaMarkdown(markdown: string): ManualQaItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: ManualQaItem[] = [];
  let currentQuestion = "";
  let answerLines: string[] = [];
  let mode: "idle" | "question" | "answer" = "idle";

  function flush() {
    const question = currentQuestion.trim();
    const answer = answerLines.join("\n").trim();
    if (question && answer) {
      items.push({ question, answer });
    }
    currentQuestion = "";
    answerLines = [];
    mode = "idle";
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const normalized = normalizeQaLabel(rawLine);

    if (/^(Q|Q\d+|Question|問題|問)[:：]\s*/i.test(normalized)) {
      flush();
      currentQuestion = normalized.replace(/^(Q|Q\d+|Question|問題|問)[:：]\s*/i, "").trim();
      mode = "question";
      continue;
    }

    if (/^(A|Answer|答案|答)[:：]\s*/i.test(normalized)) {
      answerLines = [normalized.replace(/^(A|Answer|答案|答)[:：]\s*/i, "").trim()];
      mode = "answer";
      continue;
    }

    if (mode === "question" && normalized !== "") {
      currentQuestion = [currentQuestion, normalized].filter(Boolean).join(" ").trim();
      continue;
    }

    if (mode === "answer") {
      if (line === "") {
        answerLines.push("");
      } else {
        answerLines.push(rawLine.trim());
      }
    }
  }

  flush();
  return items;
}

/** Wrap an AI operation as a tracked book_ai_job row. */
async function runJob<T>(
  bookId: string,
  jobType: AiJobType,
  input: unknown,
  fn: () => Promise<T>
): Promise<{ job: BookAiJob; result: T }> {
  const job = repos.aiJobs.create({
    bookId,
    jobType,
    status: "running",
    inputJson: redactSensitiveText(JSON.stringify(input ?? {}))
  });
  try {
    const result = await fn();
    const updated = repos.aiJobs.update(job.id, {
      status: "success",
      outputJson: redactSensitiveText(JSON.stringify(result))
    });
    return { job: updated ?? job, result };
  } catch (err) {
    repos.aiJobs.update(job.id, {
      status: "failed",
      errorMessage: "AI job failed"
    });
    throw err;
  }
}

app.use(createBooksRouter({
  repos, ctx, upload, jsonUpload, uploadRoot: UPLOAD_ROOT, bookUploadLimit: BOOK_UPLOAD_LIMIT,
  jsonIndexRole: JSON_INDEX_ROLE, readerTocRole: READER_TOC_ROLE,
  readerTocSchemaVersion: READER_TOC_SCHEMA_VERSION, readerTocSource: READER_TOC_SOURCE,
  fail, uploadErrorHandler, removeUncommittedUpload, sanitizeUploadFileName,
  isPdfUpload, matchesStoredRasterSignature, isPdfBookFile, isImageFile,
  deleteStoredBookFile, replaceParsedContentsForFile, writeJsonIndexArtifact,
  setActiveQaReferenceId, getActiveQaReferenceId, summarizeStoredJsonIndex,
  readStoredJsonIndex, parseReaderTocImportFromPayload, writeReaderTocArtifact,
  summarizeReaderToc, findLatestReaderTocFile, toReaderTocInputNodes,
  normalizePreviewRowsForApply, runJob, parseManualQaMarkdown
}));

// ---- Student read-only API -----------------------------------------------
app.use("/api/student", createStudentSessionMiddleware(studentAuth, studentAuthConfig));
app.use("/api/student", createStudentLearningHistoryRouter(repos.studentLearningHistory, studentAuthConfig));
const BLOCKED_MESSAGE = "This account/session has been blocked by the administrator.";

/**
 * Reject (HTTP 403) a student request that must be blocked: either the referenced
 * session is explicitly blocked, or the resolved public IP matches a blocked
 * session. Private/local IPs are never IP-matched (that would block all
 * localhost dev), so for those only the explicit session block applies.
 * Returns true when a response was already sent.
 */
function rejectIfBlocked(req: Request, res: Response, session: ChatSession | null): boolean {
  if (session?.isBlocked) {
    fail(res, 403, BLOCKED_MESSAGE);
    return true;
  }
  const { ip } = resolveClientIp(req);
  if (ip && !isPrivateIp(ip) && repos.chat.isIpBlocked(ip)) {
    fail(res, 403, BLOCKED_MESSAGE);
    return true;
  }
  return false;
}

app.use(createStudentBooksRouter({
  repos, findPublishedBook, fail, findPrimaryPdfSourceFile, findLatestReaderTocFile, JSON_INDEX_ROLE, getActiveQaReferenceId, readStoredJsonIndex, isPdfBookFile, resolveStudentSession, rejectIfBlocked, parseClientInfo, enrichSessionClientInfo, findManualQaAnswer, keywordChat, summarizeReaderProgress, getChapterByIdOrNull, readReaderProgressState, applyReaderProgressEvent, writeReaderProgressState, getKnowledgePointsForBook, getKnowledgePointById, readKnowledgePointState, enrichKnowledgePointWithCompletion, distinctStringValues, writeKnowledgePointState, READER_PROGRESS_SOURCE_DEFAULT
}));

// ---- Admin dashboard / accounts ------------------------------------------
// There is no dedicated users/accounts table. "Accounts" are derived from chat
// sessions (one visitor session = one account proxy), with client info stored
// on the session from request headers.
const ONLINE_WINDOW_MS = 15 * 60 * 1000;

/** Local-timezone YYYY-MM-DD key (avoids UTC cross-day miscounts). */
function localDateKey(iso: string): string {
  const d = new Date(iso);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Inclusive lower bound (ms epoch) for a dashboard range filter. */
function rangeStartMs(range: string): number {
  const now = Date.now();
  if (range === "week") return now - 7 * 86_400_000;
  if (range === "month") return now - 30 * 86_400_000;
  return 0; // "all"
}

/** Last-activity time per session = latest message, else session createdAt. */
function lastSeenBySession(messages: { sessionId: string; createdAt: string }[]) {
  const map = new Map<string, number>();
  for (const m of messages) {
    const t = Date.parse(m.createdAt);
    if (t > (map.get(m.sessionId) ?? 0)) map.set(m.sessionId, t);
  }
  return map;
}

function sessionLastActivityMs(session: ChatSession, messageLastSeen: Map<string, number>) {
  const fromSession = Date.parse(session.lastSeenAt || session.createdAt);
  const fromMessages = messageLastSeen.get(session.id) ?? 0;
  return Math.max(fromSession, fromMessages);
}

app.get("/api/admin/dashboard/stats", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const range = String(req.query.range || "month");
    const totalUsers = repos.studentUsers.count();
    const sessions = repos.chat.listSessions();
    const messages = repos.chat.listAllMessages();
    const now = Date.now();
    const lastSeen = lastSeenBySession(messages);

    // Preserve the existing 15-minute chat-session activity definition.
    const accountLast = sessions.map((s) => sessionLastActivityMs(s, lastSeen));
    const activeUsers = accountLast.filter((t) => now - t <= ONLINE_WINDOW_MS).length;
    const totalConversations = sessions.length;
    const totalMessages = messages.length;

    // Daily trend remains the number of student questions per local day.
    const start = rangeStartMs(range);
    const dayMap = new Map<string, number>();
    for (const m of messages) {
      if (m.role !== "user") continue;
      if (Date.parse(m.createdAt) < start) continue;
      const key = localDateKey(m.createdAt);
      dayMap.set(key, (dayMap.get(key) ?? 0) + 1);
    }
    const dailyConversations = [...dayMap.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return res.json({ totalUsers, activeUsers, totalConversations, totalMessages,
      dailyConversations, source: "real", asOf: new Date(now).toISOString(), isSynthetic: false });
  } catch {
    return res.status(503).json({ totalUsers: 0, activeUsers: 0, totalConversations: 0,
      totalMessages: 0, dailyConversations: [], source: "unavailable",
      asOf: new Date().toISOString(), isSynthetic: false });
  }
});

// Admin-only runtime diagnostics. Guest quota state is process-local and
// bounded; exposing aggregate counters here lets operators see saturation
// without adding a public endpoint or leaking visitor identities.
app.get("/api/admin/diagnostics/guest-usage", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  res.json({ guestUsage: guestUsageByIp.stats(guestDayKey()), asOf: new Date().toISOString() });
});

app.use(createStudentPasscodesRouter(repos));

app.use(createAccountsRouter({
  repos, onlineWindowMs: ONLINE_WINDOW_MS, lastSeenBySession, sessionLastActivityMs, describeIpLocation, fail
}));

app.use(createLearningHistoryRouter(repos.studentLearningHistory));
app.use(createQuestionAnalyticsRouter(repos.studentLearningHistory));

app.use(createStudentQuestionsRouter(repos.chat, repos.books));

// ---- Public homepage / guest AI ----------------------------------------
// These endpoints intentionally do not accept bookId. They are a small,
// rate-limited public flow. The response is atomic JSON: the browser never
// renders a provider chunk before the gateway has completed and persisted the
// answer, so a network/parser interruption cannot look like a successful reply.
app.get("/api/public/site-config", (_req, res) => {
  res.json(getPublicSiteConfig());
});

// Public, unauthenticated guest quota snapshot. Always no-store so a shared
// browser/device never caches another guest's remaining count.
app.get("/api/public/guest-quota", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const config = getPublicSiteConfig();
  const identity = guestIdentity(req);
  const day = guestDayKey();
  const usage = guestUsageByIp.get(identity, day);
  const usedCount = usage?.count ?? 0;
  const dailyLimit = config.guestDailyLimit;
  const remainingCount = Math.max(0, dailyLimit - usedCount);
  res.json({
    guestAiEnabled: config.guestAiEnabled,
    dailyLimit,
    usedCount,
    remainingCount,
    blocked: remainingCount <= 0
  });
});

app.post("/api/public/guest-ask", async (req, res) => {
  const parsed = guestAskRequestSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);

  const config = loadSiteConfig();
  if (!config.guestAiEnabled) {
    return res.status(503).json({
      status: "disabled",
      message: "目前暫停開放訪客問答，請登入後繼續使用學習功能。",
      requiresLoginForMore: true
    });
  }

  const identity = guestIdentity(req);
  const day = guestDayKey();
  const current = guestUsageByIp.get(identity, day);
  const remainingBefore = Math.max(0, config.guestDailyLimit - (current?.count ?? 0));

  if (remainingBefore <= 0) {
    guestUsageByIp.touch(identity, day, Date.now());
    return res.status(429).json({
      status: "limit_reached",
      message: "今日訪客體驗額度已使用完畢。",
      remainingGuestQuestions: 0,
      requiresLoginForMore: true
    });
  }

  const retryAfterSeconds = 20;
  const elapsed = Date.now() - (current?.lastAt ?? 0);
  if (current && current.lastAt > 0 && elapsed < retryAfterSeconds * 1000) {
    guestUsageByIp.touch(identity, day, Date.now());
    const retryAfter = Math.max(1, Math.ceil((retryAfterSeconds * 1000 - elapsed) / 1000));
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      status: "rate_limited",
      message: `為維持服務品質，請約 ${retryAfter} 秒後再試。`,
      remainingGuestQuestions: remainingBefore,
      requiresLoginForMore: false,
      retryAfterSeconds: retryAfter
    });
  }

  // Count this request against the daily quota before calling the gateway so a
  // gateway failure still consumes the attempt (matches prior mock behaviour).
  const usage = guestUsageByIp.consume(identity, day, config.guestDailyLimit, Date.now());
  if (!usage) {
    res.setHeader("Retry-After", "60");
    return res.status(503).json({ status: "busy", message: "訪客服務目前繁忙，請稍後再試或登入使用" });
  }
  const remainingGuestQuestions = Math.max(0, config.guestDailyLimit - usage.count);

  const requestId = `guest_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  // IP HMAC is a quota/risk signal only. Recovery authorization uses the
  // high-entropy recovery token generated below; IP is never the sole auth.
  const visitorIpHmac = hmacVisitorIp(identity, guestAskIpHmacSecret);
  // Generate a 256-bit recovery token. The raw token is returned to the client
  // exactly once (below); only its HMAC digest is persisted. The token is the
  // sole credential for restoring this answer later.
  const recoveryToken = generateRecoveryToken();
  const recoveryTokenDigest = digestRecoveryToken(recoveryToken, guestAskIpHmacSecret);
  const expiresAt = new Date(Date.now() + guestAskRetentionDays * 86_400_000).toISOString();
  const clientAbortController = new AbortController();
  const onRequestAborted = () => clientAbortController.abort();
  const onResponseClosed = () => {
    if (!res.writableEnded) clientAbortController.abort();
  };
  req.once("aborted", onRequestAborted);
  res.once("close", onResponseClosed);

  try {
    const { result } = await aiGateway.run({
      requestId,
      prompt: parsed.data.question,
      systemPrompt: guestSystemPrompt(parsed.data.category, parsed.data.question),
      requestSource: "guest",
      // Never persist the raw client IP as a quota scope key. The in-memory
      // rate limiter may use it transiently, but DB-backed usage uses the HMAC.
      scopeKey: visitorIpHmac,
      visitorIpHash: visitorIpHmac,
      clientSignal: clientAbortController.signal,
      preferredProvider: parsed.data.providerPreference === "auto" ? undefined : parsed.data.providerPreference
    });

    // Build the student response from an allowlisted answer contract. The raw
    // provider answer and completeness/routing diagnostics remain server-side.
    const studentAnswer = guestAnswerContentSchema.parse(
      publicStudentAnswer(buildStudentAnswer(parsed.data.question, result.answer))
    );
    const mode: "live" | "mock" = result.provider === "mock" ? "mock" : "live";
    const completion = result.completion ?? {
      complete: true,
      reasons: [],
      requestedItems: [],
      coveredItems: []
    };
    const answerStatus = completion.complete ? "success" : "incomplete";

    try {
      repos.guestAskAnswers.create({
        requestId,
        visitorIpHmac,
        recoveryTokenDigest,
        expiresAt,
        question: redactSensitiveText(parsed.data.question),
        answer: studentAnswer.markdownText,
        provider: result.provider,
        model: result.model,
        mode,
        status: answerStatus,
        finishReason: result.finishReason ?? null,
        completionJson: JSON.stringify(completion)
      });
    } catch {
      // Do not return an answer that the server failed to persist as if it were
      // durable. The provider result remains in the operational gateway log,
      // while the public response contains only a safe retry instruction.
      return res.status(500).json({
        requestId,
        status: "error",
        message: "回答已產生但保存失敗，請重新產生。",
        retryable: true,
        remainingGuestQuestions,
        requiresLoginForMore: false,
        error: {
          code: "AI_ANSWER_SAVE_FAILED",
          message: "回答保存失敗，請重新產生。",
          requestId
        }
      });
    }

    // Low-frequency opportunistic cleanup of expired answers, piggybacking on
    // answer creation so no separate scheduler is required. Best-effort; a
    // failure is swallowed so it never blocks normal Q&A.
    if (Math.random() < 0.02) {
      try {
        repos.guestAskAnswers.cleanupExpired(new Date().toISOString());
      } catch {
        /* opportunistic; ignore */
      }
    }

    res.json({
      requestId,
      status: answerStatus,
      // One-time recovery token. The client must store this to restore the
      // answer later; it is never returned again and never logged. Only its
      // HMAC digest is persisted server-side.
      recoveryToken,
      // The gateway validator and bounded provider maxOutputTokens are the
      // only answer limits. Never apply a second arbitrary character slice at
      // the API boundary.
      answer: studentAnswer.markdownText,
      structuredAnswer: studentAnswer,
      remainingGuestQuestions,
      requiresLoginForMore: remainingGuestQuestions === 0,
      retryable: !completion.complete,
      mode,
      quota: {
        used: usage.count,
        limit: config.guestDailyLimit,
        remaining: remainingGuestQuestions
      }
    });
  } catch (err) {
    if ((err instanceof AiGatewayError && err.failureKind === "client_abort") || req.aborted) {
      return;
    }
    if (err instanceof AiGatewayError) {
      const isBudget = err.code === "AI_BUDGET_EXCEEDED";
      return res.status(err.httpStatus).json({
        requestId,
        status: isBudget ? "limit_reached" : "error",
        message: guestFailureMessage(err),
        retryable: !isBudget && err.code !== "AI_INVALID_INPUT",
        remainingGuestQuestions,
        requiresLoginForMore: false,
        error: { code: err.code, message: err.publicMessage, requestId }
      });
    }
    return res.status(500).json({
      requestId,
      status: "error",
      message: "AI 服務目前暫時無法使用，請稍後再試。",
      remainingGuestQuestions,
      requiresLoginForMore: false,
      error: {
        code: "AI_INTERNAL",
        message: "AI 服務目前暫時無法使用，請稍後再試。",
        requestId
      }
    });
  } finally {
    req.off("aborted", onRequestAborted);
    res.off("close", onResponseClosed);
  }
});

/** Restore a saved answer. Auth = answerId + recovery token header (not IP). */
app.get("/api/public/guest-ask/:requestId", (req, res) => {
  const requestId = String(req.params.requestId || "");
  if (!/^guest_[a-f0-9]{16}$/.test(requestId)) return fail(res, 404, "answer not found");
  // Authorization is the per-answer recovery token. IP is deliberately not an
  // auth factor: shared NAT would let one visitor read another's answer. A
  // missing/wrong token or an expired answer all return the same generic 404.
  const token = String(req.header("x-guest-recovery-token") || "").trim();
  if (!token) return fail(res, 404, "answer not found");
  const providedDigest = digestRecoveryToken(token, guestAskIpHmacSecret);
  const saved = repos.guestAskAnswers.findActiveByRequestIdAndTokenDigest(
    requestId,
    providedDigest,
    new Date().toISOString()
  );
  if (!saved) return fail(res, 404, "answer not found");

  const studentAnswer = guestAnswerContentSchema.parse(
    publicStudentAnswer(buildStudentAnswer(saved.question, saved.answer))
  );
  const day = guestDayKey();
  const usage = guestUsageByIp.get(guestIdentity(req), day);
  const remaining = Math.max(0, loadSiteConfig().guestDailyLimit - (usage?.count ?? 0));
  const mode = saved.mode === "mock" ? "mock" : "live";
  res.json({
    requestId: saved.requestId,
    question: saved.question,
    status: saved.status,
    answer: studentAnswer.markdownText,
    structuredAnswer: studentAnswer,
    mode,
    remainingGuestQuestions: remaining,
    requiresLoginForMore: remaining === 0
  });
});

app.post("/api/public/guest-feedback", (req, res) => {
  const parsed = guestFeedbackRequestSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  // Feedback is deliberately acknowledgement-only in mock mode. It can be
  // connected to an analytics repository later without changing the client.
  res.status(202).json({ accepted: true });
});

app.get("/api/admin/site-config", (_req, res) => {
  res.json({ config: loadSiteConfig() });
});

app.put("/api/admin/site-config", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = siteConfigUpdateSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const merged = siteConfigSchema.parse({ ...loadSiteConfig(), ...parsed.data });
  repos.settings.set(SITE_CONFIG_KEY, JSON.stringify(merged));
  res.json({ config: merged, updatedAt: new Date().toISOString() });
});

// Slot D: 高普考資料快照. The router owns only HTTP; crawl/validate/upsert stay in
// Slot B's modules and the connection string stays in the environment.
app.use("/api/admin/exam-snapshots", createExamSnapshotRouter({ env, settings: repos.settings }));

// ---- AI provider / credential administration ----------------------------
// These endpoints deliberately map rows to a public shape; encryptedApiKey,
// fingerprint and transport envelope are never serialised.
function publicProviderConfig(row: ReturnType<typeof repos.aiProviders.listConfigs>[number]) {
  return { id: row.id, provider: row.provider, slug: row.slug, displayName: row.displayName, baseUrl: row.baseUrl,
    model: row.model, enabled: row.enabled, isDefault: row.isDefault, isRouterProvider: row.isRouterProvider,
    priority: row.priority, createdAt: row.createdAt, updatedAt: row.updatedAt };
}
function publicCredential(row: NonNullable<ReturnType<typeof repos.aiProviders.findCredential>>) {
  return { id: row.id, providerConfigId: row.providerConfigId, name: row.name, maskedApiKey: row.maskedApiKey,
    baseUrl: row.baseUrl, model: row.model, status: row.status, priority: row.priority, weight: row.weight,
    failureCount: row.failureCount, cooldownUntil: row.cooldownUntil, lastTestedAt: row.lastTestedAt,
    lastTestStatus: row.lastTestStatus, lastTestLatencyMs: row.lastTestLatencyMs, createdAt: row.createdAt,
    updatedAt: row.updatedAt, disabledAt: row.disabledAt,
    billingMode: row.billingMode,
    region: row.region,
    endpointProfile: row.endpointProfile,
    usageScope: row.usageScope,
    productionAuthorized: row.productionAuthorized,
    allowEvaluation: row.allowEvaluation,
    evaluationAuthorizedAt: row.evaluationAuthorizedAt,
    providerHealth: row.providerHealth,
    modelQuotas: repos.aiCredentialModelQuotas.list(row.id).map(publicModelQuota) };
}

function credentialActivationFailure(
  res: Response,
  provider: string,
  billingMode: ProviderBillingMode,
  usageScope: StoredCredentialUsageScope,
  productionAuthorized: boolean
) {
  const validation = validateCredentialActivation({ provider, billingMode, usageScope, productionAuthorized });
  if (validation.allowed) return undefined;
  return credentialFailure(res, 422, "credential_policy_violation", validation.message, {
    usageScope: validation.reason
  });
}

function publicModelQuota(row: ReturnType<typeof repos.aiCredentialModelQuotas.list>[number]) {
	  return {
	    id: row.id,
	    credentialId: row.credentialId,
	    model: row.model,
	    rpmLimit: row.rpmLimit,
	    tpmLimit: row.tpmLimit,
	    rpdLimit: row.rpdLimit,
	    requestsThisMinute: Math.max(0, row.requestsThisMinute),
	    tokensThisMinute: Math.max(0, row.tokensThisMinute),
	    requestsToday: Math.max(0, row.requestsToday),
	    minuteResetAt: row.minuteResetAt,
	    dailyResetAt: row.dailyResetAt,
	    resetTimezone: row.resetTimezone,
	    usageSource: row.usageSource === "provider_response" ? "provider_response" : "system_estimated",
	    enabled: row.enabled,
	    isDefault: row.isDefault,
	    // Pricing config fields (spec §5.1, §5.2). Exposed so the admin UI can
	    // display and edit per-model pricing. Historical usage logs keep their own
	    // immutable snapshot (spec §5.3), so editing prices here only affects
	    // future requests.
	    currency: row.currency,
	    serviceTier: row.serviceTier,
	    inputPriceUsdPerMillion: row.inputPriceUsdPerMillion,
	    outputPriceUsdPerMillion: row.outputPriceUsdPerMillion,
	    cachedInputPriceUsdPerMillion: row.cachedInputPriceUsdPerMillion,
	    cacheStorageUsdPerMillionTokenHour: row.cacheStorageUsdPerMillionTokenHour,
	    pricingEffectiveAt: row.pricingEffectiveAt,
	    pricingSource: row.pricingSource,
	    pricingUnavailable: row.pricingUnavailable,
	    createdAt: row.createdAt,
	    updatedAt: row.updatedAt,
	    remaining: {
	      rpm: row.rpmLimit === null ? null : Math.max(0, row.rpmLimit - row.requestsThisMinute),
	      tpm: row.tpmLimit === null ? null : Math.max(0, row.tpmLimit - row.tokensThisMinute),
	      rpd: row.rpdLimit === null ? null : Math.max(0, row.rpdLimit - row.requestsToday)
	    }
	  };
	}

function isMaskedCredentialValue(value: string, currentMask?: string): boolean {
  const normalized = value.trim();
  return Boolean(currentMask && normalized === currentMask)
    || normalized === "****"
    || /^[^*]{1,3}\*{4}[^*]{4}$/.test(normalized);
}

app.get("/api/admin/ai-providers", (_req, res) => {
  res.json({ providers: repos.aiProviders.listConfigs().map(publicProviderConfig) });
});
app.post("/api/admin/ai-providers", (req, res) => {
  const parsed = upsertAiProviderConfigInputSchema.safeParse(req.body);
  if (!parsed.success) return providerValidationFailure(res, parsed.error);
  let created: ReturnType<typeof repos.aiProviders.createConfig>;
  try {
    created = repos.aiProviders.createConfig(parsed.data);
  } catch (error) {
    if (error instanceof AiProviderIdentityConflictError) {
      return providerFailure(res, 409, "provider_identity_conflict", error.field === "slug" ? "此 Provider Slug 已存在，請使用其他 Slug。" : "此 Provider 顯示名稱已存在，請使用其他名稱。");
    }
    return providerFailure(res, 500, "unexpected_error", "Provider 建立失敗，請稍後再試。");
  }
  const row = created.row;
  repos.aiProviders.audit("provider.created_or_updated", "provider", row.id, { provider: row.provider });
  if (created.restored) repos.aiProviders.audit("provider.restored", "provider", row.id, { provider: row.provider });
  res.status(created.restored ? 200 : 201).json({
    provider: publicProviderConfig(row),
    code: created.restored ? "provider_restored" : "provider_created"
  });
});
app.put("/api/admin/ai-providers", (req, res) => {
  const parsed = upsertAiProviderConfigInputSchema.safeParse(req.body);
  if (!parsed.success) return providerValidationFailure(res, parsed.error);
  let row: ReturnType<typeof repos.aiProviders.upsertConfig>;
  try {
    row = repos.aiProviders.upsertConfig(parsed.data);
  } catch (error) {
    if (error instanceof AiProviderIdentityConflictError) {
      return providerFailure(res, 409, "provider_identity_conflict", error.field === "slug" ? "此 Provider Slug 已存在，請使用其他 Slug。" : "此 Provider 顯示名稱已存在，請使用其他名稱。");
    }
    return providerFailure(res, 500, "unexpected_error", "Provider 更新失敗，請稍後再試。");
  }
  repos.aiProviders.audit("provider.updated", "provider", row.id, { provider: row.provider });
  res.json({ provider: publicProviderConfig(row) });
});
app.delete("/api/admin/ai-providers/:id", (req, res) => {
  const id = String(req.params.id);
  const current = repos.aiProviders.findConfigIncludingDeleted(id);
  if (!current) return res.status(204).end();
  try {
    const result = repos.aiProviders.deleteConfig(id);
    // The repository is idempotent; a repeated DELETE never leaks secrets or
    // turns an already deleted resource into a 500.
    if (result.deleted) return res.status(204).end();
    return res.status(204).end();
  } catch (error) {
    if (error instanceof Error && error.message === "default router cannot be deleted") {
      return fail(res, 409, "此 Provider 是 Default Router，請先指定其他 Default Router 再刪除。");
    }
    return fail(res, 400, "Provider 無法刪除，請稍後再試。");
  }
});
app.get("/api/admin/ai-providers/:id/credentials", (req, res) => {
  const provider = repos.aiProviders.findConfig(String(req.params.id));
  if (!provider) return fail(res, 404, "provider not found");
  res.json({ credentials: repos.aiProviders.listCredentials(provider.id).map(publicCredential) });
});
app.get("/api/admin/ai-credentials/:credentialId/quotas", (req, res) => {
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!credential) return fail(res, 404, "credential not found");
  res.json({ quotas: repos.aiCredentialModelQuotas.list(credential.id).map(publicModelQuota) });
});
app.post("/api/admin/ai-credentials/:credentialId/quotas", (req, res) => {
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!credential) return fail(res, 404, "credential not found");
  const parsed = createAiCredentialModelQuotaInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error, "模型配額欄位格式不正確；上限須為正整數或留白");
  if (repos.aiCredentialModelQuotas.findForCredential(credential.id, parsed.data.model)) {
    return fail(res, 409, "同一 Credential 不可重複建立相同 Model 配額");
  }
  try {
    const row = repos.aiCredentialModelQuotas.create({ ...parsed.data, credentialId: credential.id });
    repos.aiProviders.audit("credential.model_quota.created", "credential_model_quota", row.id);
    return res.status(201).json({ quota: publicModelQuota(row) });
  } catch (error) {
    if (error instanceof Error && /default model/i.test(error.message)) return fail(res, 409, "預設模型必須保持啟用，請先指定其他預設模型");
    return fail(res, 400, "模型配額欄位格式不正確或時區不支援");
  }
});
app.put("/api/admin/ai-credential-quotas/:quotaId", (req, res) => {
  const current = repos.aiCredentialModelQuotas.find(String(req.params.quotaId));
  if (!current || !repos.aiProviders.findCredential(current.credentialId)) return fail(res, 404, "模型配額不存在");
  const parsed = updateAiCredentialModelQuotaInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error, "模型配額欄位格式不正確；上限須為正整數或留白");
  const duplicateModel = parsed.data.model
    ? repos.aiCredentialModelQuotas.findForCredential(current.credentialId, parsed.data.model)
    : undefined;
  if (duplicateModel && duplicateModel.id !== current.id) {
    return fail(res, 409, "同一 Credential 不可重複建立相同 Model 配額");
  }
  try {
    const row = repos.aiCredentialModelQuotas.update(current.id, parsed.data);
    if (!row) return fail(res, 404, "模型配額不存在");
    repos.aiProviders.audit("credential.model_quota.updated", "credential_model_quota", row.id);
    return res.json({ quota: publicModelQuota(row) });
  } catch (error) {
    if (error instanceof Error && /default model/i.test(error.message)) return fail(res, 409, "預設模型必須保持啟用，請先指定其他預設模型");
    return fail(res, 400, "模型配額欄位格式不正確或時區不支援");
  }
});
app.post("/api/admin/ai-credential-quotas/:quotaId/default", (req, res) => {
  const current = repos.aiCredentialModelQuotas.find(String(req.params.quotaId));
  if (!current || !repos.aiProviders.findCredential(current.credentialId)) return fail(res, 404, "模型配額不存在");
  try {
    const row = repos.aiCredentialModelQuotas.setDefault(current.id);
    if (!row) return fail(res, 404, "模型配額不存在");
    repos.aiProviders.audit("credential.model_quota.default_changed", "credential_model_quota", row.id);
    return res.json({ quota: publicModelQuota(row) });
  } catch {
    return fail(res, 409, "停用中的模型不可設為預設模型");
  }
});
app.delete("/api/admin/ai-credential-quotas/:quotaId", (req, res) => {
  const current = repos.aiCredentialModelQuotas.find(String(req.params.quotaId));
  if (!current) return res.status(204).end();
  if (!repos.aiProviders.findCredential(current.credentialId)) return res.status(204).end();
  try {
    repos.aiCredentialModelQuotas.remove(current.id);
  } catch {
    return fail(res, 409, "預設模型不可直接刪除，請先指定其他預設模型");
  }
  repos.aiProviders.audit("credential.model_quota.deleted", "credential_model_quota", current.id);
  return res.status(204).end();
});
app.post("/api/admin/ai-providers/:id/credentials", (req, res) => {
  const provider = repos.aiProviders.findConfig(String(req.params.id));
  if (!provider) return credentialFailure(res, 404, "provider_not_found", "Provider 不存在");
  const parsed = createAiCredentialInputSchema.safeParse(req.body);
  if (!parsed.success) return credentialValidationFailure(res, parsed.error);
  const policyFailure = credentialActivationFailure(
    res,
    provider.provider,
    parsed.data.billingMode,
    parsed.data.usageScope,
    parsed.data.productionAuthorized
  );
  if (policyFailure) return policyFailure;
  if (parsed.data.model && parsed.data.isDefaultModel === false) {
    return credentialFailure(res, 422, "validation_error", "Credential 欄位格式不正確", {
      isDefaultModel: "首次模型必須設為預設模型"
    });
  }
  if (isMaskedCredentialValue(parsed.data.apiKey)) {
    return credentialFailure(res, 422, "validation_error", "Credential 欄位格式不正確", {
      apiKey: "請輸入完整 API Key，不能使用遮罩值"
    });
  }
  if (repos.aiProviders.findCredentialByName(provider.id, parsed.data.name)) {
    return credentialFailure(res, 409, "credential_already_exists", "此 Credential 名稱已存在");
  }
  const fingerprint = credentialFingerprint(parsed.data.apiKey);
  if (repos.aiProviders.findByFingerprint(fingerprint)) {
    return credentialFailure(res, 409, "credential_already_exists", "此 API Key 已存在");
  }
  let encryptedApiKey: string;
  try {
    encryptedApiKey = encryptCredential(parsed.data.apiKey);
  } catch (error) {
    if (error instanceof Error && /not configured/i.test(error.message)) {
      return credentialFailure(res, 503, "credential_vault_unavailable", "Credential vault 暫時無法使用");
    }
    return credentialFailure(res, 500, "credential_encryption_failed", "Credential 加密失敗");
  }
  let row: NonNullable<ReturnType<typeof repos.aiProviders.findCredential>>;
  try {
    row = repos.aiProviders.createCredential({ ...parsed.data, providerConfigId: provider.id,
      evaluationAuthorizedAt: parsed.data.allowEvaluation ? new Date().toISOString() : null,
      evaluationAuthorizedByAdminId: parsed.data.allowEvaluation ? adminActorId(req) : null,
      encryptedApiKey, maskedApiKey: maskCredential(parsed.data.apiKey), keyFingerprint: fingerprint });
  } catch (error) {
    if (isUniqueCredentialStorageError(error)) {
      return credentialFailure(res, 409, "credential_already_exists", "此 Credential 已存在");
    }
    return credentialFailure(res, 500, "credential_storage_failed", "Credential 儲存失敗");
  }
  repos.aiProviders.audit("credential.created", "credential", row.id, { provider: provider.provider, status: row.status });
  res.status(201).json({ credential: publicCredential(row) });
});
app.put("/api/admin/ai-credentials/:credentialId", (req, res) => {
  const current = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!current) return fail(res, 404, "credential not found");
  const parsed = updateAiCredentialInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error, "Credential 欄位格式不正確");
  let { apiKey, model, rpmLimit, tpmLimit, rpdLimit, resetTimezone, isDefaultModel, ...safePatch } = parsed.data;
  // Some older clients populated the write-only input with the displayed
  // mask. Treat that as "unchanged" so a mask can never overwrite a key.
  if (apiKey && isMaskedCredentialValue(apiKey, current.maskedApiKey)) apiKey = undefined;
  const provider = repos.aiProviders.findConfig(current.providerConfigId);
  if (safePatch.name && provider && repos.aiProviders.findCredentialByName(provider.id, safePatch.name, current.id)) {
    return fail(res, 409, "credential name already exists");
  }
  if (apiKey) {
    const fingerprint = credentialFingerprint(apiKey);
    const other = repos.aiProviders.findByFingerprint(fingerprint);
    if (other && other.id !== current.id) return fail(res, 409, "credential already exists");
    try {
      Object.assign(safePatch, { encryptedApiKey: encryptCredential(apiKey), maskedApiKey: maskCredential(apiKey), keyFingerprint: fingerprint });
    } catch {
      return fail(res, 503, "credential vault is not configured");
    }
  }
  const effectiveBillingMode = safePatch.billingMode ?? current.billingMode;
  const effectiveUsageScope = safePatch.usageScope ?? current.usageScope;
  const effectiveProductionAuthorized = safePatch.productionAuthorized ?? current.productionAuthorized;
  const policyFailure = credentialActivationFailure(
    res,
    provider?.provider ?? "unknown",
    effectiveBillingMode as ProviderBillingMode,
    effectiveUsageScope as StoredCredentialUsageScope,
    effectiveProductionAuthorized
  );
  if (policyFailure) return policyFailure;
  const status = safePatch.status;
  const patch: Parameters<typeof repos.aiProviders.updateCredential>[1] = {
    ...safePatch,
    ...(safePatch.allowEvaluation === true ? { evaluationAuthorizedAt: new Date().toISOString(), evaluationAuthorizedByAdminId: adminActorId(req) } : {}),
    ...(safePatch.allowEvaluation === false ? { evaluationAuthorizedAt: null, evaluationAuthorizedByAdminId: null } : {}),
    ...(status === "disabled" ? { disabledAt: new Date().toISOString() } : status ? { disabledAt: null } : {})
  };
  let row: ReturnType<typeof repos.aiProviders.updateCredential>;
  try {
    row = repos.aiProviders.updateCredential(current.id, patch);
    if (model !== undefined && model !== null) {
      if (!model.trim()) return credentialFailure(res, 422, "validation_error", "Credential 欄位格式不正確", {
        model: "Credential Model 不可空白；請至少保留一組預設模型"
      });
      if (isDefaultModel === false) return fail(res, 400, "Credential Model 必須同步代表預設模型");
      const existingQuota = repos.aiCredentialModelQuotas.findForCredential(current.id, model);
      const quotaPatch = {
        model,
        ...(rpmLimit !== undefined ? { rpmLimit } : {}),
        ...(tpmLimit !== undefined ? { tpmLimit } : {}),
        ...(rpdLimit !== undefined ? { rpdLimit } : {}),
        ...(resetTimezone !== undefined ? { resetTimezone } : {}),
        isDefault: true,
        enabled: true
      };
      if (existingQuota) repos.aiCredentialModelQuotas.update(existingQuota.id, quotaPatch);
      else repos.aiCredentialModelQuotas.create({ ...quotaPatch, credentialId: current.id });
      row = repos.aiProviders.findCredential(current.id) ?? row;
    }
  } catch {
    return fail(res, 409, "credential could not be updated");
  }
  repos.aiProviders.audit(apiKey ? "credential.replaced" : "credential.updated", "credential", current.id, { status: row?.status });
  res.json({ credential: row ? publicCredential(row) : null });
});
app.post("/api/admin/ai-credentials/:credentialId/enable", (req, res) => {
  const current = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!current) return fail(res, 404, "credential not found");
  const provider = repos.aiProviders.findConfig(current.providerConfigId);
  const policyFailure = credentialActivationFailure(
    res,
    provider?.provider ?? "unknown",
    current.billingMode as ProviderBillingMode,
    current.usageScope as StoredCredentialUsageScope,
    current.productionAuthorized
  );
  if (policyFailure) return policyFailure;
  const row = repos.aiProviders.updateCredential(String(req.params.credentialId), { status: "active", disabledAt: null });
  if (!row) return fail(res, 404, "credential not found");
  repos.aiProviders.audit("credential.enabled", "credential", row.id);
  res.json({ credential: publicCredential(row) });
});
app.post("/api/admin/ai-credentials/:credentialId/disable", (req, res) => {
  const row = repos.aiProviders.updateCredential(String(req.params.credentialId), { status: "disabled", disabledAt: new Date().toISOString() });
  if (!row) return fail(res, 404, "credential not found");
  repos.aiProviders.audit("credential.disabled", "credential", row.id);
  res.json({ credential: publicCredential(row) });
});
app.delete("/api/admin/ai-credentials/:credentialId", (req, res) => {
  const current = repos.aiProviders.findCredentialIncludingDeleted(String(req.params.credentialId));
  if (!current) return fail(res, 404, "credential not found");
  // DELETE is idempotent: a previously soft-deleted row is already in the
  // requested state and must not produce another audit event.
  if (current.deletedAt) return res.status(204).end();
  const deletedAt = new Date().toISOString();
  const wasLastActive = current.status === "active" && repos.aiProviders
    .listCredentials(current.providerConfigId)
    .filter((row) => row.status === "active").length === 1;
  repos.aiProviders.updateCredential(current.id, { deletedAt, status: "disabled", disabledAt: deletedAt });
  repos.aiProviders.audit("credential.deleted", "credential", current.id, { lastActiveCredential: wasLastActive });
  res.status(204).end();
});
app.post("/api/admin/ai-credentials/:credentialId/test", async (req, res) => {
  const started = Date.now();
  let upstreamRequestSent = false;
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  const safeTestResponse = (status: "success" | "failed", reason: string, endpointProfile: string | null) => ({
    status,
    reason,
    latencyMs: Date.now() - started,
    endpointProfile,
    upstreamRequestSent
  });
  if (!credential) {
    return res.status(404).json(safeTestResponse("failed", "local_validation_failed", null));
  }
  const provider = repos.aiProviders.findConfig(credential.providerConfigId);
  if (!provider) {
    return res.status(404).json(safeTestResponse("failed", "provider_instance_not_found", null));
  }
  const managedProvider = provider.provider as "openai" | "gemini" | "kimi" | "qwen" | "zai";
  const configuredEndpointProfile = credential.endpointProfile?.trim() || undefined;
  const endpointProfile = managedProvider === "gemini"
    ? configuredEndpointProfile ?? "gemini_native"
    : configuredEndpointProfile ?? null;
  if (managedProvider === "gemini" && configuredEndpointProfile && !["gemini_native", "gemini_openai_compatible"].includes(configuredEndpointProfile)) {
    const response = safeTestResponse("failed", "wrong_endpoint_profile", endpointProfile);
    repos.aiProviders.recordTest(credential.id, "failed", response.latencyMs);
    repos.aiProviders.audit("credential.tested", "credential", credential.id, {
      providerConfigId: provider.id,
      providerSlug: provider.slug,
      result: "failed",
      validationReason: response.reason,
      endpointProfile: response.endpointProfile,
      latencyMs: response.latencyMs,
      upstreamRequestSent: response.upstreamRequestSent
    });
    return res.status(422).json(response);
  }
  try {
    // Decrypt only for a bounded local sanity check. The plaintext never
    // leaves this process and is not included in logs or response metadata.
    const apiKey = decryptCredential(credential.encryptedApiKey);
    if (!apiKey.trim() || /[\r\n]/.test(apiKey)) {
      const response = safeTestResponse("failed", "local_validation_failed", endpointProfile);
      repos.aiProviders.recordTest(credential.id, "failed", response.latencyMs);
      repos.aiProviders.audit("credential.tested", "credential", credential.id, {
        providerConfigId: provider.id,
        providerSlug: provider.slug,
        result: "failed",
        validationReason: response.reason,
        endpointProfile: response.endpointProfile,
        latencyMs: response.latencyMs,
        upstreamRequestSent: response.upstreamRequestSent
      });
      return res.status(422).json(response);
    }
  } catch {
    const response = safeTestResponse("failed", "local_validation_failed", endpointProfile);
    repos.aiProviders.recordTest(credential.id, "failed", response.latencyMs);
    repos.aiProviders.audit("credential.tested", "credential", credential.id, {
      providerConfigId: provider.id,
      providerSlug: provider.slug,
      result: "failed",
      validationReason: response.reason,
      endpointProfile: response.endpointProfile,
      latencyMs: response.latencyMs,
      upstreamRequestSent: response.upstreamRequestSent
    });
    return res.status(422).json(response);
  }
  if (managedProvider === "qwen") {
    const endpoint = validateQwenEndpoint({
      baseUrl: credential.baseUrl ?? provider.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1",
      region: credential.region ?? undefined,
      endpointProfile: credential.endpointProfile ?? undefined
    });
    if (!endpoint.ok) {
      const reason = endpoint.reason;
      const health = healthForCredentialVerification(reason);
      repos.aiProviders.updateCredential(credential.id, {
        providerHealth: health,
        ...(health === "access_denied" || health === "quota_exhausted"
          ? { status: "disabled", disabledAt: new Date().toISOString() }
          : {})
      });
      const response = safeTestResponse("failed", reason, endpointProfile);
      repos.aiProviders.recordTest(credential.id, response.status, response.latencyMs);
      repos.aiProviders.audit("credential.tested", "credential", credential.id, {
        providerConfigId: provider.id,
        providerSlug: provider.slug,
        result: response.status,
        validationReason: response.reason,
        endpointProfile: response.endpointProfile,
        latencyMs: response.latencyMs,
        upstreamRequestSent: response.upstreamRequestSent,
        region: credential.region
      });
      return res.status(422).json(response);
    }
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    // Uses the same sanitised adapter path as production; no upstream body is exposed.
    const adapter = new CredentialBackedProvider(
      managedProvider,
      repos,
      provider.model || defaultModelForManagedProvider(managedProvider),
      credential.id,
      "development_interactive",
      () => { upstreamRequestSent = true; }
    );
    await adapter.generate({ requestId: `credential_test_${randomUUID()}`, prompt: "Reply with OK.", maxOutputTokens: 8, signal: controller.signal });
    const response = safeTestResponse("success", "valid", endpointProfile);
    repos.aiProviders.recordTest(credential.id, response.status, response.latencyMs);
    repos.aiProviders.audit("credential.tested", "credential", credential.id, {
      providerConfigId: provider.id,
      providerSlug: provider.slug,
      result: response.status,
      validationReason: response.reason,
      endpointProfile: response.endpointProfile,
      latencyMs: response.latencyMs,
      upstreamRequestSent: response.upstreamRequestSent,
      region: credential.region
    });
    res.json(response);
  } catch (error) {
    const status = error instanceof AiGatewayError ? error.upstreamStatus : undefined;
    const reason = controller.signal.aborted
      ? "provider_timeout"
      : !upstreamRequestSent
        ? error instanceof AiGatewayError && error.fallbackReason === "quota_exhausted"
          ? "quota_exhausted"
          : "local_validation_failed"
        : classifyCredentialVerification({
            status,
            apiKeyPresent: true,
            quotaExhausted: status === 429 && error instanceof AiGatewayError && error.fallbackReason === "quota_exhausted"
          });
    const health = healthForCredentialVerification(
      reason === "provider_timeout"
        ? "provider_unavailable"
        : reason === "local_validation_failed"
          ? "unknown"
          : reason
    );
    repos.aiProviders.updateCredential(credential.id, {
      providerHealth: health,
      ...(health === "access_denied" || health === "quota_exhausted"
        ? { status: "disabled", disabledAt: new Date().toISOString() }
        : {})
    });
    const response = safeTestResponse("failed", reason, endpointProfile);
    repos.aiProviders.recordTest(credential.id, response.status, response.latencyMs);
    repos.aiProviders.audit("credential.tested", "credential", credential.id, {
      providerConfigId: provider.id,
      providerSlug: provider.slug,
      result: response.status,
      validationReason: response.reason,
      httpStatus: status,
      endpointProfile: response.endpointProfile,
      latencyMs: response.latencyMs,
      upstreamRequestSent: response.upstreamRequestSent,
      region: credential.region,
      health
    });
    const responseStatus = reason === "rate_limited" || reason === "quota_exhausted" ? 429 : 503;
    res.status(responseStatus).json(response);
  } finally {
    clearTimeout(timeout);
  }
});

app.use(createAiAnalyticsRouter({ analytics, fail, requireAdminAccess }));

// ---- Controlled Live Evaluation ------------------------------------------
// Live remains disabled until an administrator stores an explicit allowlist,
// enables the feature, enables a dedicated Evaluation Pool, and completes a
// short-lived preflight/confirmation handshake.
app.use(createAiEvaluationsRouter({ repos, evaluationService, liveEvaluationService, evaluationGovernanceService, requireAdminAccess, fail }, "live"));

app.get("/api/admin/ai-pilot/production-readiness", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json(pilotService.productionReadiness());
});

app.post("/api/admin/ai-pilot/readiness-review", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  try { res.json(pilotService.review(req.body as Record<string, unknown>, adminActorId(req))); }
  catch (error) { pilotServiceError(res, error); }
});

app.get("/api/admin/ai-pilot/settings", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ settings: pilotService.settings() });
});

app.put("/api/admin/ai-pilot/settings", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  try {
    const body = req.body as Record<string, unknown>;
    const current = pilotService.settings();
    const categories = Array.isArray(body.allowedTaskCategories) && body.allowedTaskCategories.every((value) => typeof value === "string")
      ? body.allowedTaskCategories as Array<"programming" | "mathematics" | "knowledge"> : current.allowedTaskCategories;
    const stopPolicy = body.stopPolicy && typeof body.stopPolicy === "object" && !Array.isArray(body.stopPolicy) ? body.stopPolicy as typeof current.stopPolicy : current.stopPolicy;
    const settings = pilotService.saveSettings({
      enabled: body.enabled === true,
      trafficPercentage: body.trafficPercentage === undefined ? current.trafficPercentage : Number(body.trafficPercentage),
      allowedTaskCategories: categories,
      allowVerification: body.allowVerification === undefined ? current.allowVerification : body.allowVerification === true,
      allowAdjudication: body.allowAdjudication === undefined ? current.allowAdjudication : body.allowAdjudication === true,
      maxModelCallsPerRequest: body.maxModelCallsPerRequest === undefined ? current.maxModelCallsPerRequest : Number(body.maxModelCallsPerRequest),
      pilotVersion: typeof body.pilotVersion === "string" ? body.pilotVersion : current.pilotVersion,
      stopPolicy
    }, adminActorId(req));
    res.json({ settings });
  } catch (error) { pilotServiceError(res, error); }
});

app.post("/api/admin/ai-pilot/disable", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ settings: pilotService.disable("admin_kill_switch", adminActorId(req)) });
});

app.get("/api/admin/ai-pilot/metrics", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ metrics: pilotService.metrics() });
});

app.use(createAiEvaluationsRouter({ repos, evaluationService, liveEvaluationService, evaluationGovernanceService, requireAdminAccess, fail }, "governance"));

app.get("/api/admin/ai-budget-policies", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ policies: repos.aiBudgetPolicies.list() });
});

app.put("/api/admin/ai-budget-policies/:id", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = updateAiBudgetPolicyInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const updated = repos.aiBudgetPolicies.update(req.params.id, parsed.data);
  if (!updated) return fail(res, 404, "budget policy not found");
  res.json({ policy: updated });
});

app.post("/api/admin/ai-budget-policies", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = createAiBudgetPolicyInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const policy = repos.aiBudgetPolicies.upsertByScope(parsed.data);
  res.status(201).json({ policy });
});

// ---- Token Pool management (spec §6) --------------------------------------
// All routes are admin-only (requireAdminAccess) and audit-logged. Pool and
// model-limit mutations validate that newDailyLimit >= used + reserved so an
// admin can never lower a cap below current in-flight usage.

app.get("/api/admin/ai-token-pools", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const pools = repos.aiTokenPools.list().map(publicTokenPool);
  res.json({ pools });
});

app.post("/api/admin/ai-token-pools", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = createAiTokenPoolInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const existing = repos.aiTokenPools.findByType(parsed.data.poolType);
  if (existing) return fail(res, 409, "token pool type already exists");
  const created = repos.aiTokenPools.create({
    name: parsed.data.name,
    poolType: parsed.data.poolType,
    timezone: parsed.data.timezone,
    dailyLimit: parsed.data.dailyLimit,
    warningThreshold: parsed.data.warningThreshold,
    throttleThreshold: parsed.data.throttleThreshold,
    criticalThreshold: parsed.data.criticalThreshold,
    resetAt: new Date(Date.now() + 86_400_000).toISOString(),
    enabled: parsed.data.enabled
  });
  repos.aiProviders.audit("token_pool.created", "token_pool", created.id, { poolType: created.poolType });
  res.status(201).json({ pool: publicTokenPool(created) });
});

app.patch("/api/admin/ai-token-pools/:id", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const current = repos.aiTokenPools.findById(req.params.id);
  if (!current) return fail(res, 404, "token pool not found");
  const parsed = updateAiTokenPoolInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  // Validate: newDailyLimit must cover current committed usage.
  if (parsed.data.dailyLimit !== undefined) {
    const committed = current.usedTokens + current.reservedTokens;
    if (parsed.data.dailyLimit < committed) {
      res.status(409).json({ error: "daily_limit_below_current_usage", code: "daily_limit_below_current_usage" });
      return;
    }
  }
  // Validate: thresholds strictly increasing when all three provided.
  const w = parsed.data.warningThreshold ?? current.warningThreshold;
  const t = parsed.data.throttleThreshold ?? current.throttleThreshold;
  const c = parsed.data.criticalThreshold ?? current.criticalThreshold;
  if (!(w < t && t < c)) {
    res.status(409).json({ error: "thresholds must be strictly increasing", code: "invalid_thresholds" });
    return;
  }
  const updated = repos.aiTokenPools.update(req.params.id, parsed.data);
  if (!updated) return fail(res, 404, "token pool not found");
  repos.aiProviders.audit("token_pool.updated", "token_pool", updated.id, { poolType: updated.poolType });
  res.json({ pool: publicTokenPool(updated) });
});

// ---- Logical Model Registry ------------------------------------------------

app.get("/api/admin/ai-logical-models", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ logicalModels: repos.aiLogicalModels.list() });
});

app.post("/api/admin/ai-logical-models", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = upsertAiLogicalModelInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  if (parsed.data.providerConfigId) {
    const provider = repos.aiProviders.findConfig(parsed.data.providerConfigId);
    if (!provider || provider.provider !== parsed.data.providerId) return fail(res, 422, "logical model provider instance does not match adapter type");
  }
  const row = repos.aiLogicalModels.upsert(parsed.data);
  repos.aiProviders.audit("logical_model.upserted", "logical_model", row.id, { logicalModelId: row.logicalModelId });
  res.status(201).json({ logicalModel: row });
});

app.patch("/api/admin/ai-logical-models/:logicalModelId", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = updateAiLogicalModelInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  if (parsed.data.providerConfigId) {
    const currentProvider = repos.aiLogicalModels.findByLogicalId(req.params.logicalModelId);
    const provider = repos.aiProviders.findConfig(parsed.data.providerConfigId);
    const adapter = parsed.data.providerId ?? currentProvider?.providerId;
    if (!provider || provider.provider !== adapter) return fail(res, 422, "logical model provider instance does not match adapter type");
  }
  const updated = repos.aiLogicalModels.update(req.params.logicalModelId, parsed.data);
  if (!updated) return fail(res, 404, "logical model not found");
  repos.aiProviders.audit("logical_model.updated", "logical_model", updated.id, { logicalModelId: updated.logicalModelId });
  res.json({ logicalModel: updated });
});

// ---- Model Daily Limits ----------------------------------------------------

app.get("/api/admin/ai-model-limits", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ modelLimits: repos.aiModelDailyLimits.list() });
});

app.patch("/api/admin/ai-model-limits/:logicalModelId", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const parsed = updateAiModelDailyLimitInputSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const current = repos.aiModelDailyLimits.findByLogicalModel(req.params.logicalModelId);
  if (!current) return fail(res, 404, "model daily limit not found");
  // Validate: newDailyLimit must cover current committed usage.
  if (parsed.data.dailyLimit !== undefined) {
    const committed = current.usedTokens + current.reservedTokens;
    if (parsed.data.dailyLimit < committed) {
      res.status(409).json({ error: "daily_limit_below_current_usage", code: "daily_limit_below_current_usage" });
      return;
    }
  }
  // Validate: fallbackLogicalModelId must not be self.
  if (parsed.data.fallbackLogicalModelId !== undefined && parsed.data.fallbackLogicalModelId !== null) {
    if (parsed.data.fallbackLogicalModelId === req.params.logicalModelId) {
      res.status(409).json({ error: "fallback_logical_model_cannot_be_self", code: "fallback_cycle_detected" });
      return;
    }
    // Detect cycles up to 10 hops.
    const target = repos.aiModelDailyLimits.findByLogicalModel(parsed.data.fallbackLogicalModelId);
    if (target) {
      let cursor: string | null = parsed.data.fallbackLogicalModelId;
      for (let i = 0; i < 10 && cursor; i += 1) {
        const row = repos.aiModelDailyLimits.findByLogicalModel(cursor);
        cursor = row?.fallbackLogicalModelId ?? null;
        if (cursor === req.params.logicalModelId) {
          res.status(409).json({ error: "fallback cycle detected", code: "fallback_cycle_detected" });
          return;
        }
      }
    }
  }
  const updated = repos.aiModelDailyLimits.update(req.params.logicalModelId, parsed.data);
  if (!updated) return fail(res, 404, "model daily limit not found");
  repos.aiProviders.audit("model_limit.updated", "model_daily_limit", updated.id, { logicalModelId: updated.logicalModelId });
  res.json({ modelLimit: updated });
});

// ---- Token Pool usage (today) ---------------------------------------------

app.get("/api/admin/ai-token-usage/today", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const pools = repos.aiTokenPools.list().map((pool) => {
    const modelLimits = repos.aiModelDailyLimits.findByPool(pool.id);
    const modelHardCapsTotal = modelLimits.reduce((sum, m) => sum + m.dailyLimit, 0);
    return {
      ...publicTokenPool(pool),
      unallocatedCapacity: Math.max(0, pool.dailyLimit - modelHardCapsTotal)
    };
  });
  const models = repos.aiModelDailyLimits.list().map((m) => {
    const committed = m.usedTokens + m.reservedTokens;
    return {
      logicalModelId: m.logicalModelId,
      poolId: m.poolId,
      dailyLimit: m.dailyLimit,
      usedTokens: m.usedTokens,
      reservedTokens: m.reservedTokens,
      committedTokens: committed,
      remaining: Math.max(0, m.dailyLimit - committed),
      utilizationRatio: m.dailyLimit > 0 ? committed / m.dailyLimit : 0,
      priority: m.priority,
      fallbackLogicalModelId: m.fallbackLogicalModelId,
      enabled: m.enabled,
      allowSecondModelVerification: m.allowSecondModelVerification
    };
  });
  res.json({ date: todayTaipei(), pools, models });
});

app.get("/api/admin/ai-token-usage/models", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  res.json({ models: repos.aiModelDailyLimits.list() });
});

// ---- OpenAI Credential daily quota (per-key independent daily ledger) ----
// Lists ALL OpenAI credentials across every provider='openai' config (not just
// the default/router config) with their daily limit + today's usage. Non-OpenAI
// credentials never appear here. Pool summary is an aggregate only.
app.get("/api/admin/ai-quota-center/openai-credentials", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const openAi = repos.aiCredentialDailyUsage.listOpenAiCredentialIds();
  const credentialIds = openAi.map((row) => row.credentialId);
  const usageByCred = new Map(
    repos.aiCredentialDailyUsage.listTodayForCredentials(credentialIds).map((u) => [u.credentialId, u])
  );
  const credentials = openAi.map((row) => {
    const credential = repos.aiProviders.findCredential(row.credentialId);
    if (!credential) return null;
    const config = repos.aiProviders.findConfig(row.providerConfigId);
    const limit = repos.aiCredentialDailyUsage.findLimit(row.credentialId);
    const usage = usageByCred.get(row.credentialId);
    const usedTokens = usage?.usedTokens ?? 0;
    const reservedTokens = usage?.reservedTokens ?? 0;
    const dailyTokenLimit = limit?.dailyTokenLimit ?? null;
    const limitEnabled = limit?.enabled ?? false;
    return {
      credentialId: credential.id,
      instanceName: config?.displayName ?? config?.slug ?? null,
      name: credential.name,
      maskedApiKey: credential.maskedApiKey,
      status: credential.status,
      cooldownUntil: credential.cooldownUntil,
      dailyTokenLimit,
      dailyCostLimitMicroUsd: limit?.dailyCostLimitMicroUsd ?? null,
      timezone: limit?.timezone ?? "Asia/Taipei",
      limitEnabled,
      usedTokens,
      reservedTokens,
      remainingTokens: dailyTokenLimit !== null ? Math.max(0, dailyTokenLimit - usedTokens - reservedTokens) : null,
      utilizationRatio: dailyTokenLimit !== null && dailyTokenLimit > 0 ? (usedTokens + reservedTokens) / dailyTokenLimit : 0,
      requestCount: usage?.requestCount ?? 0,
      actualCostMicroUsd: usage?.actualCostMicroUsd ?? 0,
      costSource: usage?.costSource ?? "unconfigured",
      providerModel: usage?.providerModel ?? null,
      resetAt: usage?.resetAt ?? limit?.resetAt ?? null,
      lastUsedAt: usage?.lastUsedAt ?? null
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);

  const poolSummary = {
    label: "OpenAI 金鑰彙總",
    credentialCount: credentials.length,
    usedTokens: credentials.reduce((sum, c) => sum + c.usedTokens, 0),
    reservedTokens: credentials.reduce((sum, c) => sum + c.reservedTokens, 0),
    requestCount: credentials.reduce((sum, c) => sum + c.requestCount, 0),
    actualCostMicroUsd: credentials.reduce((sum, c) => sum + c.actualCostMicroUsd, 0),
    isAggregate: true
  };
  res.json({ date: todayTaipei(), credentials, poolSummary });
});

app.get("/api/admin/ai-quota-center/openai-credentials/:credentialId", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!credential) return fail(res, 404, "credential not found");
  const config = repos.aiProviders.findConfig(credential.providerConfigId);
  if (config?.provider !== "openai") return fail(res, 400, "OPENAI_CREDENTIAL_REQUIRED");
  const limit = repos.aiCredentialDailyUsage.findLimit(credential.id);
  const usageRows = repos.aiCredentialDailyUsage.listTodayForCredentials([credential.id]);
  const usage = usageRows[0];
  const reservation = repos.aiCredentialDailyUsage.latestReservation(credential.id);
  res.json({
    credentialId: credential.id,
    name: credential.name,
    maskedApiKey: credential.maskedApiKey,
    limit,
    usage: usage ?? null,
    latestReservation: reservation ?? null
  });
});

app.get("/api/admin/ai-quota-center/openai-credentials/:credentialId/trend", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!credential) return fail(res, 404, "credential not found");
  const config = repos.aiProviders.findConfig(credential.providerConfigId);
  if (config?.provider !== "openai") return fail(res, 400, "OPENAI_CREDENTIAL_REQUIRED");
  const from = typeof req.query.from === "string" ? req.query.from : "1970-01-01";
  const to = typeof req.query.to === "string" ? req.query.to : todayTaipei();
  res.json({ history: repos.aiCredentialDailyUsage.listHistory(credential.id, from, to) });
});

app.put("/api/admin/ai-quota-center/openai-credentials/:credentialId/daily-limit", (req, res) => {
  if (!requireAdminAccess(req, res)) return;
  const credential = repos.aiProviders.findCredential(String(req.params.credentialId));
  if (!credential) return fail(res, 404, "credential not found");
  const config = repos.aiProviders.findConfig(credential.providerConfigId);
  if (config?.provider !== "openai") return fail(res, 400, "OPENAI_CREDENTIAL_REQUIRED");
  const body = req.body ?? {};
  const patch: {
    dailyTokenLimit?: number | null;
    dailyCostLimitMicroUsd?: number | null;
    timezone?: string;
    warningThreshold?: number;
    enabled?: boolean;
  } = {};
  if (body.dailyTokenLimit !== undefined) {
    const value = body.dailyTokenLimit;
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
      return fail(res, 400, "INVALID_DAILY_LIMIT");
    }
    patch.dailyTokenLimit = value;
  }
  if (body.dailyCostLimitMicroUsd !== undefined) {
    const value = body.dailyCostLimitMicroUsd;
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
      return fail(res, 400, "INVALID_DAILY_LIMIT");
    }
    patch.dailyCostLimitMicroUsd = value;
  }
  if (body.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: body.timezone }).format();
      patch.timezone = body.timezone;
    } catch {
      return fail(res, 400, "INVALID_TIMEZONE");
    }
  }
  if (body.warningThreshold !== undefined) {
    if (typeof body.warningThreshold !== "number" || body.warningThreshold < 0 || body.warningThreshold > 100) {
      return fail(res, 400, "INVALID_DAILY_LIMIT");
    }
    patch.warningThreshold = body.warningThreshold;
  }
  if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
  const limit = repos.aiCredentialDailyUsage.updateLimit(credential.id, patch);
  repos.aiProviders.audit("credential_daily_limit_update", "provider", credential.id, {
    credentialId: credential.id,
    ...patch
  });
  res.json({ limit });
});

/** Public-facing token pool shape (strips nothing sensitive; pools have no secrets). */
function publicTokenPool(pool: { id: string; name: string; poolType: string; timezone: string; dailyLimit: number; usedTokens: number; reservedTokens: number; warningThreshold: number; throttleThreshold: number; criticalThreshold: number; resetAt: string; enabled: boolean }) {
  const committed = pool.usedTokens + pool.reservedTokens;
  return {
    ...pool,
    committedTokens: committed,
    remaining: Math.max(0, pool.dailyLimit - committed),
    utilizationRatio: pool.dailyLimit > 0 ? committed / pool.dailyLimit : 0
  };
}

// ---- Appearance settings -------------------------------------------------
// Public read (admin + student); admin-only update. Missing settings fall back
// to defaults so the UI never blanks out.
app.get("/api/appearance-settings", (_req, res) => {
  res.json({ settings: loadAppearance() });
});

app.put("/api/admin/appearance-settings", (req, res) => {
  const parsed = appearanceSettingsUpdateSchema.safeParse(req.body);
  if (!parsed.success) return failValidation(res, parsed.error);
  const merged = appearanceSettingsSchema.parse({ ...loadAppearance(), ...parsed.data });
  repos.settings.set(APPEARANCE_KEY, JSON.stringify(merged));
  res.json({ settings: merged });
});

app.post("/api/admin/appearance-settings/upload", appearanceUpload.single("file"), (req: Request, res: Response, next: NextFunction) => {
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) return fail(res, 400, "image is required (png/jpg/jpeg/webp, <=2MB)");
  if (file.size > APPEARANCE_UPLOAD_LIMIT) return fail(res, 413, "uploaded file is too large");
  if (!matchesAppearanceSignature(file.mimetype, file.buffer)) {
    return fail(res, 415, "unsupported image content");
  }
  if (!existsSync(APPEARANCE_UPLOAD_DIR)) mkdirSync(APPEARANCE_UPLOAD_DIR, { recursive: true });
  const filename = `${randomUUID()}${APPEARANCE_IMAGE_TYPES.get(file.mimetype)}`;
  const path = resolve(APPEARANCE_UPLOAD_DIR, filename);
  let persisted = false;
  try {
    writeNewUploadFile(path, file.buffer);
    persisted = true;
    res.status(201).json({ url: `/api/uploads/appearance/${filename}` });
  } catch (error) {
    if (persisted) removeUncommittedUpload(path);
    next(error);
  }
}, uploadErrorHandler);

// Unmatched `/api/*` requests must answer JSON, not Express' HTML 404 page
// (which prints a stack trace in development). Non-API paths fall through, so
// static assets and the SPA keep their existing behaviour.
app.use(apiNotFoundHandler());

// The 256 KiB parser mounted for learning history raises the same
// `entity.too.large` type as the global 2 MB parser, so the error type alone
// cannot tell the two apart. The shared handler keeps BATCH_TOO_LARGE meaning
// "learning history batch too large"; every other oversize body is generic.
app.use(oversizeJsonBodyHandler());

// A body that is not valid JSON is a client error, not an internal one: answer
// 400 INVALID_JSON before the 500 boundary below claims it. The parser's own
// message can echo the request body, so it is never forwarded.
app.use(invalidJsonBodyHandler());

// Do not let Express' development error page expose stack traces or request
// details. Provider and credential errors are already sanitised above; this is
// the final boundary for unexpected failures such as a database constraint.
app.use((_error: unknown, _req: Request, res: Response, _next: (error?: unknown) => void) => {
  if (res.headersSent) return;
  res.status(500).json({ error: "internal server error" });
});

  return app;
}
