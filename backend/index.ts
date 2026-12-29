import { createClient } from "redis";
import { createSubmissionApp } from "./app.ts";
import { InMemorySubmissionStore, RedisSubmissionStore, type SubmissionStore } from "./store.ts";

async function createRuntimeStore(): Promise<SubmissionStore> {
  const redisUrl = (process.env.REDIS_URL || "").trim();
  if (!redisUrl) {
    console.warn("REDIS_URL not set; starting backend with in-memory fallback store.");
    return new InMemorySubmissionStore();
  }

  const client = createClient({ url: redisUrl });
  client.on("error", (err) => console.error("Redis client error:", err));
  await client.connect();
  return new RedisSubmissionStore(client);
}

const port = Number(process.env.PORT || 3000);
const store = await createRuntimeStore();
const app = createSubmissionApp(store);

const server = app.listen(port, () => {
  console.log(`Online Code Runner backend listening on port ${port} (${store.mode} store)`);
});

async function shutdown(signal: string) {
  console.log(`Received ${signal}; closing server...`);
  server.close(async () => {
    await store.close?.().catch(() => {});
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
