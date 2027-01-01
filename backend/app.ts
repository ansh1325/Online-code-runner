import express from "express";
import { randomUUID } from "node:crypto";
import {
  SUPPORTED_LANGUAGES,
  type SubmissionPayload,
  type SubmissionRecord,
  type SubmissionStore,
  type SupportedLanguage,
} from "./store.ts";
import { createRateLimiterMiddleware } from "./middleware.ts";

const MAX_CODE_BYTES = 64 * 1024;
const LANGUAGE_SET = new Set<string>(SUPPORTED_LANGUAGES);

export function validateSubmissionBody(body: unknown):
  | { ok: true; value: SubmissionPayload }
  | { ok: false; error: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Request body must be a JSON object." };
  }

  const candidate = body as Record<string, unknown>;
  const userId = typeof candidate.userId === "string" ? candidate.userId.trim() : "";
  const question = typeof candidate.question === "string" ? candidate.question.trim() : "";
  const code = typeof candidate.code === "string" ? candidate.code : "";
  const rawLang = typeof candidate.language === "string" ? candidate.language.trim().toLowerCase() : "";

  if (!userId) return { ok: false, error: "userId is required." };
  if (!question) return { ok: false, error: "question is required." };
  if (!code.trim()) return { ok: false, error: "code cannot be empty." };
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
    return { ok: false, error: "code exceeds 64 KB size limit." };
  }
  if (!LANGUAGE_SET.has(rawLang)) {
    return {
      ok: false,
      error: `Unsupported language '${rawLang}'. Supported: ${SUPPORTED_LANGUAGES.join(", ")}.`,
    };
  }

  return {
    ok: true,
    value: {
      userId,
      question,
      code,
      language: rawLang as SupportedLanguage,
    },
  };
}

export function createSubmissionApp(store: SubmissionStore) {
  const app = express();
  app.use(express.json({ limit: "128kb" }));
  app.use(createRateLimiterMiddleware());

  app.get("/health", async (_req, res) => {
    const healthy = await store.isHealthy();
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "degraded",
      storeMode: store.mode,
      timestamp: new Date().toISOString(),
    });
  });

  app.post("/submission", async (req, res) => {
    const validated = validateSubmissionBody(req.body);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }

    const now = new Date().toISOString();
    const record: SubmissionRecord = {
      submissionId: randomUUID(),
      ...validated.value,
      status: "queued",
      createdAt: now,
      updatedAt: now,
    };

    try {
      await store.enqueue(record);
      return res.status(202).json({
        submissionId: record.submissionId,
        status: record.status,
        language: record.language,
        message: "Queued for execution",
      });
    } catch (err) {
      console.error("Failed to enqueue submission:", err);
      return res.status(503).json({ error: "Execution queue unavailable." });
    }
  });

  app.get("/submission/:submissionId", async (req, res) => {
    const submissionId = (req.params.submissionId || "").trim();
    if (!submissionId) {
      return res.status(400).json({ error: "submissionId is required." });
    }

    try {
      const record = await store.getById(submissionId);
      if (!record) {
        return res.status(404).json({ error: "Submission not found." });
      }
      return res.status(200).json({
        submissionId: record.submissionId,
        userId: record.userId,
        question: record.question,
        language: record.language,
        status: record.status,
        stdout: record.stdout ?? "",
        stderr: record.stderr ?? "",
        runtimeMs: record.runtimeMs ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
    } catch (err) {
      console.error("Failed to fetch submission status:", err);
      return res.status(500).json({ error: "Could not read submission status." });
    }
  });

  return app;
}
