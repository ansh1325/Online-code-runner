import { describe, expect, test } from "bun:test";
import {
  createSubmissionWorker,
  parseSubmissionJob,
  SUBMISSION_KEY_PREFIX,
  type SubmissionRecord,
  type WorkerRedisClient,
} from "./index.ts";

interface RecordedWrite {
  key: string;
  options: { EX?: number } | undefined;
  record: SubmissionRecord;
}

class FakeRedisClient implements WorkerRedisClient {
  isOpen = true;
  readonly queue: string[];
  readonly store = new Map<string, string>();
  readonly writes: RecordedWrite[] = [];
  quitCalls = 0;

  constructor(initialQueue: string[] = []) {
    this.queue = [...initialQueue];
  }

  async rPop(_key: string): Promise<string | null> {
    return this.queue.pop() ?? null;
  }

  async set(key: string, value: string, options?: { EX?: number }): Promise<unknown> {
    this.store.set(key, value);
    this.writes.push({
      key,
      options,
      record: JSON.parse(value) as SubmissionRecord,
    });
    return "OK";
  }

  async quit(): Promise<unknown> {
    this.quitCalls += 1;
    this.isOpen = false;
    return "OK";
  }
}

function makeQueuedJob(overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  return {
    submissionId: "sub-123",
    userId: "ansh1325",
    question: "two-sum",
    code: "console.log('ok')",
    language: "javascript",
    status: "queued",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("worker/index queue consumer", () => {
  test("parseSubmissionJob validates required fields and rejects malformed payloads", () => {
    expect(parseSubmissionJob("not-json")).toBeNull();
    expect(parseSubmissionJob("[]")).toBeNull();
    expect(parseSubmissionJob(JSON.stringify({ submissionId: "", code: "x", language: "python" }))).toBeNull();
    expect(parseSubmissionJob(JSON.stringify({ submissionId: "id1", code: "   ", language: "python" }))).toBeNull();
    expect(parseSubmissionJob(JSON.stringify({ submissionId: "id1", code: "print(1)", language: "" }))).toBeNull();

    const parsed = parseSubmissionJob(
      JSON.stringify(makeQueuedJob({ submissionId: "id-42", language: " TypeScript " }))
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.submissionId).toBe("id-42");
    expect(parsed?.language).toBe("typescript");
  });

  test("returns empty for idle queue and skips invalid queue items cleanly", async () => {
    const redis = new FakeRedisClient(["not-valid-json"]);
    let executorCalls = 0;
    const errors: string[] = [];

    const worker = createSubmissionWorker({
      client: redis,
      executor: async () => {
        executorCalls += 1;
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
          runtimeMs: 1,
          language: "javascript",
        };
      },
      onError: (_err, context) => errors.push(context),
    });

    const invalidResult = await worker.processOnce();
    expect(invalidResult.outcome).toBe("invalid");
    expect(errors).toEqual(["parse-job"]);
    expect(redis.writes.length).toBe(0);
    expect(executorCalls).toBe(0);

    const emptyResult = await worker.processOnce();
    expect(emptyResult.outcome).toBe("empty");
  });

  test("persists running before executing and saves completed result with TTL", async () => {
    const job = makeQueuedJob({ submissionId: "sub-ok" });
    const redis = new FakeRedisClient([JSON.stringify(job)]);
    let tick = 1000;
    let statusDuringExec: string | undefined;

    const worker = createSubmissionWorker({
      client: redis,
      ttlSeconds: 3600,
      now: () => {
        tick += 25;
        return tick;
      },
      executor: async (req) => {
        const savedRaw = redis.store.get(`${SUBMISSION_KEY_PREFIX}${job.submissionId}`);
        const saved = savedRaw ? (JSON.parse(savedRaw) as SubmissionRecord) : undefined;
        statusDuringExec = saved?.status;
        expect(req.language).toBe("javascript");
        expect(req.code).toBe(job.code);
        return {
          exitCode: 0,
          stdout: "hello\n",
          stderr: "",
          timedOut: false,
          truncated: false,
          runtimeMs: 17,
          language: "javascript",
        };
      },
    });

    const result = await worker.processOnce();
    expect(result.outcome).toBe("processed");
    expect(statusDuringExec).toBe("running");
    expect(redis.writes.length).toBe(2);

    const runningWrite = redis.writes[0];
    const finalWrite = redis.writes[1];
    expect(runningWrite).toBeDefined();
    expect(finalWrite).toBeDefined();
    if (!runningWrite || !finalWrite) return;

    expect(runningWrite.key).toBe("submission:sub-ok");
    expect(runningWrite.options).toEqual({ EX: 3600 });
    expect(runningWrite.record.status).toBe("running");

    expect(finalWrite.key).toBe("submission:sub-ok");
    expect(finalWrite.options).toEqual({ EX: 3600 });
    expect(finalWrite.record.status).toBe("completed");
    expect(finalWrite.record.stdout).toBe("hello\n");
    expect(finalWrite.record.stderr).toBe("");
    expect(finalWrite.record.runtimeMs).toBe(17);
    expect(finalWrite.record.userId).toBe("ansh1325");
    expect(finalWrite.record.question).toBe("two-sum");
    expect(finalWrite.record.createdAt).toBe(job.createdAt);
  });

  test("marks failed status on non-zero exit, timeout, and thrown executor error", async () => {
    const jobs = [
      makeQueuedJob({ submissionId: "sub-throw", language: "ruby" }),
      makeQueuedJob({ submissionId: "sub-timeout", language: "javascript" }),
      makeQueuedJob({ submissionId: "sub-exit", language: "python" }),
    ];
    const redis = new FakeRedisClient(jobs.map((j) => JSON.stringify(j)));
    let tick = 5000;

    const worker = createSubmissionWorker({
      client: redis,
      ttlSeconds: 120,
      now: () => {
        tick += 10;
        return tick;
      },
      executor: async (req) => {
        if (req.language === "python") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "ZeroDivisionError",
            timedOut: false,
            truncated: false,
            runtimeMs: 9,
            language: "python",
          };
        }
        if (req.language === "javascript") {
          return {
            exitCode: null,
            stdout: "",
            stderr: "",
            timedOut: true,
            truncated: false,
            runtimeMs: 120,
            language: "javascript",
          };
        }
        throw new Error("Unsupported execution language: ruby");
      },
    });

    const exitRes = await worker.processOnce();
    expect(exitRes.outcome).toBe("processed");
    if (exitRes.outcome === "processed") {
      expect(exitRes.record.status).toBe("failed");
      expect(exitRes.record.stderr).toBe("ZeroDivisionError");
      expect(exitRes.record.runtimeMs).toBe(9);
    }

    const timeoutRes = await worker.processOnce();
    expect(timeoutRes.outcome).toBe("processed");
    if (timeoutRes.outcome === "processed") {
      expect(timeoutRes.record.status).toBe("failed");
      expect(timeoutRes.record.stderr).toBe("Execution timed out.");
      expect(timeoutRes.record.runtimeMs).toBe(120);
    }

    const throwRes = await worker.processOnce();
    expect(throwRes.outcome).toBe("processed");
    if (throwRes.outcome === "processed") {
      expect(throwRes.record.status).toBe("failed");
      expect(throwRes.record.stderr).toContain("Unsupported execution language");
      expect(throwRes.record.runtimeMs).toBe(10);
    }

    for (const write of redis.writes) {
      expect(write.options).toEqual({ EX: 120 });
    }
  });

  test("runs real executeSubmission end-to-end and saves normalized output", async () => {
    const job = makeQueuedJob({
      submissionId: "sub-e2e",
      language: "javascript",
      code: 'console.log("worker-e2e-ok");',
    });
    const redis = new FakeRedisClient([JSON.stringify(job)]);
    const worker = createSubmissionWorker({ client: redis, ttlSeconds: 600 });

    const res = await worker.processOnce();
    expect(res.outcome).toBe("processed");
    expect(redis.writes.length).toBe(2);

    const first = redis.writes[0];
    const second = redis.writes[1];
    expect(first?.record.status).toBe("running");
    expect(second?.record.status).toBe("completed");
    expect((second?.record.stdout ?? "").replace(/\r\n/g, "\n").trim()).toBe("worker-e2e-ok");
    expect(typeof second?.record.runtimeMs).toBe("number");
  });

  test("stop cancels idle poll timer immediately and waits for in-flight jobs", async () => {
    const idleRedis = new FakeRedisClient();
    const idleWorker = createSubmissionWorker({
      client: idleRedis,
      pollIntervalMs: 60_000,
    });

    const idleStart = idleWorker.start();
    await Promise.resolve();
    const stopStartedAt = performance.now();
    await idleWorker.stop();
    await idleStart;
    expect(performance.now() - stopStartedAt).toBeLessThan(500);
    expect(idleWorker.isRunning).toBe(false);

    const job = makeQueuedJob({ submissionId: "sub-inflight" });
    const busyRedis = new FakeRedisClient([JSON.stringify(job)]);
    let releaseExec: (() => void) | undefined;
    let execStarted = false;
    const execEntered = new Promise<void>((resolve) => {
      releaseExec = resolve;
    });

    let finishGate: (() => void) | undefined;
    const waitToFinish = new Promise<void>((resolve) => {
      finishGate = resolve;
    });

    const busyWorker = createSubmissionWorker({
      client: busyRedis,
      pollIntervalMs: 60_000,
      executor: async () => {
        execStarted = true;
        releaseExec?.();
        await waitToFinish;
        return {
          exitCode: 0,
          stdout: "done",
          stderr: "",
          timedOut: false,
          truncated: false,
          runtimeMs: 5,
          language: "javascript",
        };
      },
    });

    const busyStart = busyWorker.start();
    await execEntered;
    expect(execStarted).toBe(true);

    const stopPromise = busyWorker.stop();
    finishGate?.();
    await stopPromise;
    await busyStart;

    expect(busyWorker.isRunning).toBe(false);
    const lastWrite = busyRedis.writes[busyRedis.writes.length - 1];
    expect(lastWrite?.record.status).toBe("completed");
    expect(lastWrite?.record.stdout).toBe("done");
  });
});
