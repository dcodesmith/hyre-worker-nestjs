# AGENTS.md

Workspace instructions for **hyre-worker-nestjs** (Tripdly's NestJS API & worker service: BullMQ queues, Prisma/PostgreSQL, Redis, Resend, Meta WhatsApp Cloud API, Twilio Verify SMS OTP, Flutterwave, FlightAware, OpenAI).

## Module Layout Conventions

Every feature module under `src/modules/<module>/` follows colocated file conventions:

- **`<module>.interface.ts`** — All exported and internal `interface` / `type` declarations for the module. Do not declare module types inline inside `.service.ts`, `.client.ts`, `.controller.ts`, `.guard.ts`, `.processor.ts`, or `.builder.ts`.
- **`<module>.const.ts`** — Module constants, timeouts, regexes, template maps, and config tables.
- **`<module>.error.ts`** — Module error classes and error codes (extending `AppException` for HTTP/domain errors).
- **`<module>.module.ts`**, **`<module>.service.ts`** / **`<module>.client.ts`**, **`<module>.controller.ts`** — NestJS DI building blocks.
- **`<name>.spec.ts`** — Unit tests colocated beside source files; E2E tests live in `test/<feature>.e2e-spec.ts`.

## Shared Infrastructure (Reuse — Never Reinvent)

- **Outbound HTTP (`HttpClientService`):** Always use the `@Global()` `HttpClientService` (`src/modules/http-client/http-client.service.ts`) via `httpClientService.createClient(...)`. **Never use raw `fetch()`** in `src/` (enforced by Biome `noRestrictedGlobals`). Mock HTTP clients in tests using `src/modules/http-client/http-client.fixtures.ts`.
- **PII Masking:** Never log raw emails or phone numbers. Use `maskEmail()` and `maskPhone()` from `src/shared/helper.ts`.
- **Webhook & Secret Comparison:** Use `timingSafeSecretMatch()` from `src/common/security/webhook-signature.helper.ts` for constant-time secret/token comparisons.
- **Rate Limiting:** Use `ClientIpThrottlerGuard` (`src/common/throttling/client-ip-throttler.guard.ts`), not raw `ThrottlerGuard`.
- **Environment Config:** Validate all env vars with Zod in `src/config/env.config.ts` and add tests in `src/config/env.config.spec.ts`.
- **Dead Code:** Delete unused code, legacy endpoints, and unused dependencies immediately — do not leave compatibility shims or dead paths behind.

## Testing Standards

- **Favor E2E tests (`test/*.e2e-spec.ts`)** over heavy mocked unit tests for controllers, webhooks, Prisma queries, queues, and cross-module flows.
- Write colocated Vitest unit tests (`*.spec.ts`) for pure logic, policies, mappers, and edge cases.
- Use `mockPinoLoggerToken` from `@/testing/nest-pino-logger.mock` in NestJS testing modules.

## Engineering Workflow

- Follow KISS and YAGNI — prefer the simplest clean solution over speculative abstractions.
- Review tradeoffs and confirm in plain language before large or architectural changes (no forced A/B/C or 1A reply codes).
- **Do not push commits** or open/modify PRs unless explicitly asked — commit locally and summarize changes.
- Never stage or delete untracked local editor/skill files.

## Commands

- `pnpm run check` / `pnpm run check:fix` — Biome lint & format (includes `fetch` restriction)
- `pnpm run deadcode` — Knip dead-code check (unused files, dependencies, unlisted imports)
- `pnpm run type-check` — Prisma generate + `tsc --noEmit`
- `pnpm run build` — Prisma generate + SWC Nest build
- `pnpm test --run` — Vitest unit test suite
- `pnpm test:e2e <file>` — Vitest E2E test suite (requires Docker for Postgres/Redis Testcontainers)
- `pnpm run eval:booking-agent` — On-demand golden prompt eval for the WhatsApp booking agent (requires `OPENAI_API_KEY`)
