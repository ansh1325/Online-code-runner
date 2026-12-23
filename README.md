# Online Code Runner

Asynchronous code-execution API and queue worker built with **Bun**, **TypeScript**, **Express**, and **Redis** (`LPUSH` / `RPOP` task queue).

## Architecture

1. **`backend/` (`index.ts`)**: Express API listening on port `3000` (`POST /submission`, `GET /submission/:submissionId`) that validates submission payloads (`userId`, `question`, `code`, `language`) and enqueues jobs to the Redis `problems` list.
2. **`worker/` (`index.ts`)**: Redis consumer worker polling the `problems` queue (`rPop`) and dispatching language execution (`c++` handler stub).

## Setup

```bash
# Backend
cd backend && bun install && bun run index.ts

# Worker
cd worker && bun install && bun run index.ts
```

Set `REDIS_URL` inside `.env` for both `backend/` and `worker/`.

## License

MIT
