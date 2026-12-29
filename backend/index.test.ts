import { describe, expect, test } from "bun:test";
import { createSubmissionApp, validateSubmissionBody } from "./app.ts";
import { InMemorySubmissionStore } from "./store.ts";

describe("Online-code-runner submission API", () => {
  test("rejects invalid payloads and unsupported languages cleanly", () => {
    expect(validateSubmissionBody(null).ok).toBe(false);
    expect(validateSubmissionBody({ userId: "", question: "two-sum", code: "x", language: "c++" }).ok).toBe(false);
    expect(validateSubmissionBody({ userId: "u1", question: "two-sum", code: "   ", language: "python" }).ok).toBe(false);
    const badLang = validateSubmissionBody({ userId: "u1", question: "two-sum", code: "print(1)", language: "brainfuck" });
    expect(badLang.ok).toBe(false);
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
