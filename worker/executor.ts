import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

export type WorkerLanguage = "c++" | "cpp" | "python" | "javascript" | "typescript";

export interface ExecutionRequest {
  code: string;
  language: WorkerLanguage | string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface ExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  runtimeMs: number;
  language: string;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;

function resolveCompilerOrRuntime(language: string, sourceFile: string, outBin: string): {
  compileCmd?: string[];
  runCmd: string[];
} {
  const norm = language.trim().toLowerCase();
  if (norm === "python" || norm === "py") {
    const pyExe = process.env.PYTHON_BIN || "python";
    return { runCmd: [pyExe, sourceFile] };
  }
  if (norm === "javascript" || norm === "js") {
    return { runCmd: [process.execPath, "run", sourceFile] };
  }
  if (norm === "typescript" || norm === "ts") {
    return { runCmd: [process.execPath, "run", sourceFile] };
  }
  if (norm === "c++" || norm === "cpp") {
    const mingw = "C:\\MinGW\\bin\\g++.exe";
    const gpp = process.env.GPP_BIN || (existsSync(mingw) ? mingw : "g++");
    return {
      compileCmd: [gpp, "-O2", "-std=gnu++17", sourceFile, "-o", outBin],
      runCmd: [outBin],
    };
  }
  throw new Error(`Unsupported execution language: ${language}`);
}

function sourceExtension(language: string): string {
  const norm = language.trim().toLowerCase();
  if (norm === "python" || norm === "py") return "main.py";
  if (norm === "javascript" || norm === "js") return "main.js";
  if (norm === "typescript" || norm === "ts") return "main.ts";
  if (norm === "c++" || norm === "cpp") return "main.cpp";
  return "code.txt";
}

function capOutput(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const normalized = text.replace(/\r\n/g, "\n");
  const buf = Buffer.from(normalized, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { value: normalized, truncated: false };
  }
  const sliced = buf.subarray(0, maxBytes).toString("utf8");
  return { value: `${sliced}\n...[truncated]`, truncated: true };
}

async function spawnWithTimeout(cmd: string[], cwd: string, timeoutMs: number): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // process may already have exited
    }
  }, timeoutMs);

  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeSubmission(req: ExecutionRequest): Promise<ExecutionResult> {
  const timeoutMs = Math.max(50, req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = Math.max(256, req.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const normLang = req.language.trim().toLowerCase();
  const workDir = await mkdtemp(join(tmpdir(), "ocr-exec-"));
  const srcPath = join(workDir, sourceExtension(normLang));
  const outBin = join(workDir, process.platform === "win32" ? "a.exe" : "a.out");
  const startedAt = performance.now();

  try {
    const plan = resolveCompilerOrRuntime(normLang, srcPath, outBin);
    await writeFile(srcPath, req.code, "utf8");

    if (plan.compileCmd) {
      const comp = await spawnWithTimeout(plan.compileCmd, workDir, Math.max(timeoutMs, 15000));
      if (comp.timedOut || comp.exitCode !== 0) {
        const cappedErr = capOutput(comp.stderr || "Compilation failed", maxBytes);
        return {
          exitCode: comp.exitCode,
          stdout: "",
          stderr: cappedErr.value,
          timedOut: comp.timedOut,
          truncated: cappedErr.truncated,
          runtimeMs: Math.round(performance.now() - startedAt),
          language: normLang,
        };
      }
    }

    const run = await spawnWithTimeout(plan.runCmd, workDir, timeoutMs);
    const outCap = capOutput(run.stdout, maxBytes);
    const errCap = capOutput(run.stderr, maxBytes);
    return {
      exitCode: run.exitCode,
      stdout: outCap.value,
      stderr: errCap.value,
      timedOut: run.timedOut,
      truncated: outCap.truncated || errCap.truncated,
      runtimeMs: Math.round(performance.now() - startedAt),
      language: normLang,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
