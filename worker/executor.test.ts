import { describe, expect, test } from "bun:test";
import { executeSubmission } from "./executor.ts";

describe("worker/executor executeSubmission", () => {
  test("executes JavaScript and TypeScript snippets and captures stdout cleanly", async () => {
    const jsRes = await executeSubmission({
      language: "javascript",
      code: 'console.log("js-ok");',
    });
    expect(jsRes.exitCode).toBe(0);
    expect(jsRes.stdout.trim()).toBe("js-ok");
    expect(jsRes.timedOut).toBe(false);

    const tsRes = await executeSubmission({
      language: "typescript",
      code: 'const sum = (a: number, b: number): number => a + b; console.log(sum(19, 23));',
    });
    expect(tsRes.exitCode).toBe(0);
    expect(tsRes.stdout.trim()).toBe("42");
  });

  test("executes Python code and captures runtime stderr on exceptions", async () => {
    const okRes = await executeSubmission({
      language: "python",
      code: "print('py-ok')",
    });
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout.trim()).toBe("py-ok");

    const failRes = await executeSubmission({
      language: "python",
      code: "raise ValueError('boom-trace')",
    });
    expect(failRes.exitCode).not.toBe(0);
    expect(failRes.stderr).toContain("boom-trace");
  });

  test("enforces execution timeout cleanly on infinite loops", async () => {
    const res = await executeSubmission({
      language: "javascript",
      code: "while (true) {}",
      timeoutMs: 120,
    });
    expect(res.timedOut).toBe(true);
  });

  test("truncates oversized stdout cleanly without unbounded memory growth", async () => {
    const res = await executeSubmission({
      language: "javascript",
      code: 'console.log("x".repeat(4000));',
      maxOutputBytes: 512,
    });
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.stdout).toContain("...[truncated]");
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThan(700);
  });

  test("rejects unsupported languages cleanly", async () => {
    await expect(
      executeSubmission({ language: "ruby", code: 'puts "hi"' })
    ).rejects.toThrow("Unsupported execution language");
  });
});
