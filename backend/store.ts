export const SUPPORTED_LANGUAGES = ["c++", "cpp", "python", "javascript", "typescript"] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export type SubmissionStatus = "queued" | "running" | "completed" | "failed";

export interface SubmissionRecord {
  submissionId: string;
  userId: string;
  question: string;
  code: string;
  language: SupportedLanguage;
  status: SubmissionStatus;
  stdout?: string;
  stderr?: string;
  runtimeMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SubmissionPayload {
  userId: string;
  question: string;
  code: string;
  language: SupportedLanguage;
}

export interface SubmissionStore {
  readonly mode: "redis" | "memory";
  isHealthy(): Promise<boolean>;
  enqueue(record: SubmissionRecord): Promise<void>;
  getById(submissionId: string): Promise<SubmissionRecord | null>;
  close?(): Promise<void>;
}

const SUBMISSION_KEY_PREFIX = "submission:";
const QUEUE_KEY = "problems";

export class InMemorySubmissionStore implements SubmissionStore {
  readonly mode = "memory" as const;
  readonly queue: SubmissionRecord[] = [];
  private readonly records = new Map<string, SubmissionRecord>();

  async isHealthy(): Promise<boolean> {
    return true;
  }

  async enqueue(record: SubmissionRecord): Promise<void> {
    this.records.set(record.submissionId, record);
    this.queue.push(record);
  }

  async getById(submissionId: string): Promise<SubmissionRecord | null> {
    return this.records.get(submissionId) ?? null;
  }
}

export interface RedisLikeClient {
  isOpen?: boolean;
  ping(): Promise<string>;
  lPush(key: string, value: string): Promise<number>;
  set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  quit(): Promise<unknown>;
}

export class RedisSubmissionStore implements SubmissionStore {
  readonly mode = "redis" as const;

  constructor(private readonly client: RedisLikeClient, private readonly ttlSeconds = 86400) {}

  async isHealthy(): Promise<boolean> {
    try {
      if (this.client.isOpen === false) return false;
      const pong = await this.client.ping();
      return pong === "PONG";
    } catch {
      return false;
    }
  }

  async enqueue(record: SubmissionRecord): Promise<void> {
    const serialized = JSON.stringify(record);
    await this.client.set(`${SUBMISSION_KEY_PREFIX}${record.submissionId}`, serialized, {
      EX: this.ttlSeconds,
    });
    await this.client.lPush(QUEUE_KEY, serialized);
  }

  async getById(submissionId: string): Promise<SubmissionRecord | null> {
    const raw = await this.client.get(`${SUBMISSION_KEY_PREFIX}${submissionId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SubmissionRecord;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    if (this.client.isOpen !== false) {
      await this.client.quit();
    }
  }
}
