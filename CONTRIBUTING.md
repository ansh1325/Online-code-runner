# Contributing to Online Code Runner

Thank you for helping improve **Online Code Runner**!

## Repository Layout

- `backend/` — Express + Bun API receiving submissions (`POST /submission`, `GET /submission/:submissionId`) and pushing tasks to Redis.
- `worker/` — Bun worker polling the Redis `problems` queue (`rPop`) and running language handlers.

## Local Development Workflow

1. Fork or create a feature branch off `main` (e.g., `feat/queue-validation` or `docs/setup-notes`).
2. Configure `REDIS_URL` inside `.env` for both `backend/` and `worker/` (never commit `.env` secrets).
3. Install dependencies and start each service with Bun:
   ```bash
   cd backend && bun install && bun run index.ts
   cd worker && bun install && bun run index.ts
   ```
4. Verify your API and queue behavior locally before opening a Pull Request.

## Pull Request Checklist

- Keep commits focused and descriptive.
- Do not include credentials, API keys, or local `.env` files.
- Summarize what changed and how it was tested in your PR description.
