import { createClient } from "redis";
import {
  executeSubmission,
  type ExecutionRequest,
  type ExecutionResult,
} from "./executor.ts";

export const QUEUE_KEY = "problems";
export const SUBMISSION_KEY_PREFIX = "submission:";
export const DEFAULT_SUBMISSION_TTL_SECONDS = 86400;
export const DEFAULT_POLL_INTERVAL_MS = 1000;

export type SubmissionStatus = "queued" | "running" | "completed" | "failed";

export interface SubmissionRecord {
  submissionId: string;
  userId: string;
  question: string;
  code: string;
  language: string;
  status: SubmissionStatus;
  stdout?: string;
  stderr?: string;
  runtimeMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRedisClient {
  isOpen?: boolean;
  rPop(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
  quit(): Promise<unknown>;
}

export type SubmissionExecutor = (req: ExecutionRequest) => Promise<ExecutionResult>;

export type ProcessJobResult =
  | { outcome: "empty" }
  | { outcome: "invalid"; reason: string }
  | { outcome: "processed"; record: SubmissionRecord };

export interface WorkerOptions {
  client: WorkerRedisClient;
  executor?: SubmissionExecutor;
  queueKey?: string;
  keyPrefix?: string;
  ttlSeconds?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  now?: () => number;
  onJobStart?: (record: SubmissionRecord) => void;
  onJobFinish?: (record: SubmissionRecord) => void;
  onError?: (error: unknown, context: string) => void;
}

export interface SubmissionWorker {
  readonly isRunning: boolean;
  processOnce(): Promise<ProcessJobResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface CancellableSleep {
  promise: Promise<void>;
  cancel: () => void;
}

function createSleep(ms: number): CancellableSleep {
  if (ms <= 0) {
    return {
      promise: Promise.resolve(),
      cancel: () => {},
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let resolveFn: (() => void) | undefined;

  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = undefined;
      resolve();
    }, ms);
  });

  const cancel = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveFn?.();
  };

  return { promise, cancel };
}

function isSubmissionStatus(value: unknown): value is SubmissionStatus {
  return value === "queued" || value === "running" || value === "completed" || value === "failed";
}

export function parseSubmissionJob(raw: string): SubmissionRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  const submissionId = typeof candidate.submissionId === "string" ? candidate.submissionId.trim() : "";
  const code = typeof candidate.code === "string" ? candidate.code : "";
  const language = typeof candidate.language === "string" ? candidate.language.trim().toLowerCase() : "";

  if (!submissionId || !code.trim() || !language) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const record: SubmissionRecord = {
    submissionId,
    userId: typeof candidate.userId === "string" ? candidate.userId : "",
    question: typeof candidate.question === "string" ? candidate.question : "",
    code,
    language,
    status: isSubmissionStatus(candidate.status) ? candidate.status : "queued",
    createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : nowIso,
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : nowIso,
  };

  if (typeof candidate.stdout === "string") {
    record.stdout = candidate.stdout;
  }
  if (typeof candidate.stderr === "string") {
    record.stderr = candidate.stderr;
  }
  if (typeof candidate.runtimeMs === "number" && Number.isFinite(candidate.runtimeMs)) {
    record.runtimeMs = candidate.runtimeMs;
  }

  return record;
}

async function persistSubmission(
  client: WorkerRedisClient,
  keyPrefix: string,
  record: SubmissionRecord,
  ttlSeconds: number
): Promise<void> {
  await client.set(`${keyPrefix}${record.submissionId}`, JSON.stringify(record), {
    EX: ttlSeconds,
  });
}

export async function processSubmission(
  job: SubmissionRecord,
  options: WorkerOptions
): Promise<SubmissionRecord> {
  const executor = options.executor ?? executeSubmission;
  const keyPrefix = options.keyPrefix ?? SUBMISSION_KEY_PREFIX;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_SUBMISSION_TTL_SECONDS;
  const now = options.now ?? (() => Date.now());

  const runningRecord: SubmissionRecord = {
    ...job,
    status: "running",
    updatedAt: new Date(now()).toISOString(),
  };

  await persistSubmission(options.client, keyPrefix, runningRecord, ttlSeconds);
  options.onJobStart?.(runningRecord);

  const startedAt = now();
  const request: ExecutionRequest = {
    code: job.code,
    language: job.language,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  };

  let finalRecord: SubmissionRecord;
  try {
    const result = await executor(request);
    const failed = result.timedOut || result.exitCode !== 0;
    const stderr = result.timedOut && !result.stderr.trim() ? "Execution timed out." : result.stderr;

    finalRecord = {
      ...runningRecord,
      status: failed ? "failed" : "completed",
      stdout: result.stdout,
      stderr,
      runtimeMs: result.runtimeMs,
      updatedAt: new Date(now()).toISOString(),
    };
  } catch (err) {
    finalRecord = {
      ...runningRecord,
      status: "failed",
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      runtimeMs: Math.max(0, Math.round(now() - startedAt)),
      updatedAt: new Date(now()).toISOString(),
    };
  }

  await persistSubmission(options.client, keyPrefix, finalRecord, ttlSeconds);
  options.onJobFinish?.(finalRecord);
  return finalRecord;
}

export async function processNextJob(options: WorkerOptions): Promise<ProcessJobResult> {
  const queueKey = options.queueKey ?? QUEUE_KEY;
  const raw = await options.client.rPop(queueKey);
  if (raw === null) {
    return { outcome: "empty" };
  }

  const job = parseSubmissionJob(raw);
  if (!job) {
    options.onError?.(new Error("Invalid submission payload in queue."), "parse-job");
    return { outcome: "invalid", reason: "Malformed submission payload or missing required fields." };
  }

  const record = await processSubmission(job, options);
  return { outcome: "processed", record };
}

export function createSubmissionWorker(options: WorkerOptions): SubmissionWorker {
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  let running = false;
  let currentSleep: CancellableSleep | null = null;
  let loopPromise: Promise<void> | null = null;

  const processOnce = async (): Promise<ProcessJobResult> => processNextJob(options);

  const start = async (): Promise<void> => {
    if (loopPromise) {
      return loopPromise;
    }

    running = true;
    loopPromise = (async () => {
      while (running) {
        try {
          const result = await processOnce();
          if (result.outcome !== "empty") {
            continue;
          }
        } catch (err) {
          options.onError?.(err, "poll-loop");
        }

        if (!running) {
          break;
        }

        currentSleep = createSleep(pollIntervalMs);
        await currentSleep.promise;
        currentSleep = null;
      }
    })();

    try {
      await loopPromise;
    } finally {
      running = false;
      currentSleep?.cancel();
      currentSleep = null;
      loopPromise = null;
    }
  };

  const stop = async (): Promise<void> => {
    running = false;
    currentSleep?.cancel();
    if (loopPromise) {
      await loopPromise;
    }
  };

  return {
    get isRunning(): boolean {
      return running;
    },
    processOnce,
    start,
    stop,
  };
}

async function runWorkerDaemon(): Promise<void> {
  const redisUrl = (process.env.REDIS_URL || "").trim();
  if (!redisUrl) {
    console.error("REDIS_URL is not set; exiting worker.");
    process.exitCode = 1;
    return;
  }

  const parsedPoll = Number(process.env.WORKER_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
  const parsedTtl = Number(process.env.SUBMISSION_TTL_SECONDS || DEFAULT_SUBMISSION_TTL_SECONDS);
  const pollIntervalMs = Number.isFinite(parsedPoll) && parsedPoll >= 0 ? parsedPoll : DEFAULT_POLL_INTERVAL_MS;
  const ttlSeconds = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : DEFAULT_SUBMISSION_TTL_SECONDS;

  const client = createClient({ url: redisUrl });
  client.on("error", (err) => console.error("Redis client error:", err));
  await client.connect();

  const worker = createSubmissionWorker({
    client,
    pollIntervalMs,
    ttlSeconds,
    onJobStart: (job) => {
      console.log(`Running submission ${job.submissionId} (${job.language})`);
    },
    onJobFinish: (record) => {
      console.log(`Finished submission ${record.submissionId}: ${record.status} (${record.runtimeMs ?? 0}ms)`);
    },
    onError: (err, context) => {
      console.error(`Worker error (${context}):`, err);
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; stopping worker gracefully...`);
    try {
      await worker.stop();
    } finally {
      if (client.isOpen) {
        await client.quit().catch((err) => console.error("Error closing Redis client:", err));
      }
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  console.log("Online Code Runner worker started; polling problems queue.");
  await worker.start();
  if (!shuttingDown && client.isOpen) {
    await client.quit().catch(() => {});
  }
}

if (import.meta.main) {
  runWorkerDaemon().catch((err) => {
    console.error("Fatal worker error:", err);
    process.exit(1);
  });
}
