import { describe, expect, test } from "bun:test";
import { createSubmissionApp, validateSubmissionBody } from "./app.ts";
import { InMemorySubmissionStore } from "./store.ts";
import { createRateLimiterMiddleware } from "./middleware.ts";

describe("Online-code-runner submission API", () => {
  test("rejects invalid payloads and unsupported languages cleanly", () => {
    expect(validateSubmissionBody(null).ok).toBe(false);
    expect(validateSubmissionBody({ userId: "", question: "two-sum", code: "x", language: "c++" }).ok).toBe(false);
    expect(validateSubmissionBody({ userId: "u1", question: "two-sum", code: "   ", language: "python" }).ok).toBe(false);
    const badLang = validateSubmissionBody({ userId: "u1", question: "two-sum", code: "print(1)", language: "brainfuck" });
    expect(badLang.ok).toBe(false);
  });

  test("rate limiter middleware enforces HTTP 429 and propagates X-Request-Id & CORS headers", async () => {
    const store = new InMemorySubmissionStore();
    const app = createSubmissionApp(store);
    // Recreate app with tighter rate limits for testing
    const customApp = express();
    customApp.use(express.json());
    customApp.use(createRateLimiterMiddleware({ windowMs: 10_000, maxRequests: 2 }));
    customApp.get("/test", (_req, res) => res.json({ ok: true }));

    const server = customApp.listen(0);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res1 = await fetch(`${baseUrl}/test`, { headers: { "X-Request-Id": "req-custom-123" } });
      expect(res1.status).toBe(200);
      expect(res1.headers.get("X-Request-Id")).toBe("req-custom-123");
      expect(res1.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const res2 = await fetch(`${baseUrl}/test`);
      expect(res2.status).toBe(200);
      expect(res2.headers.get("X-Request-Id")).toBeTruthy();

      // 3rd request should trigger rate limit (maxRequests: 2)
      const res3 = await fetch(`${baseUrl}/test`);
      expect(res3.status).toBe(429);
      const json3 = (await res3.json()) as { error: string };
      expect(json3.error).toContain("Too many requests");
      expect(res3.headers.get("Retry-After")).toBeTruthy();

      const optionsRes = await fetch(`${baseUrl}/test`, { method: "OPTIONS" });
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    } finally {
      server.close();
    }
  });

  test("POST /submission enqueues valid payload and GET /submission/:id returns status", async () => {
    const store = new InMemorySubmissionStore();
    const app = createSubmissionApp(store);
    const server = app.listen(0);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { status: string; storeMode: string };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.storeMode).toBe("memory");

      const postRes = await fetch(`${baseUrl}/submission`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: "ansh1325",
          question: "two-sum",
          code: "int main() { return 0; }",
          language: "C++",
        }),
      });
      expect(postRes.status).toBe(202);
      expect(postRes.headers.get("X-Request-Id")).toBeTruthy();
      expect(postRes.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const postJson = (await postRes.json()) as { submissionId: string; status: string; language: string };
      expect(postJson.submissionId).toBeTruthy();
      expect(postJson.status).toBe("queued");
      expect(postJson.language).toBe("c++");
      expect(store.queue.length).toBe(1);

      const getRes = await fetch(`${baseUrl}/submission/${postJson.submissionId}`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { status: string; userId: string; question: string };
      expect(getJson.status).toBe("queued");
      expect(getJson.userId).toBe("ansh1325");
      expect(getJson.question).toBe("two-sum");

      const missingRes = await fetch(`${baseUrl}/submission/nonexistent-id`);
      expect(missingRes.status).toBe(404);
    } finally {
      server.close();
    }
  });
});

import express from "express";
