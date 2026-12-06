# syntax=docker/dockerfile:1
# STAGE 1: Build
FROM node:22.12.0-bookworm-slim AS builder

WORKDIR /app

# Build-time placeholder so `prisma generate` can resolve DATABASE_URL during `pnpm build`.
# The ARG is available as an env var during RUN commands in this stage only;
# it does NOT persist into the final production image.
ARG DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder

# Install openssl so Prisma can detect the correct engine binary (ca-certificates for Sentry CLI upload)
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*

# Update corepack (bundled version has outdated signing keys) and enable pnpm
RUN npm install -g corepack@latest && corepack enable pnpm

# Copy only lockfiles first for optimal caching
COPY package.json pnpm-lock.yaml ./

# Fetch dependencies (can be cached by Docker)
RUN pnpm fetch

# Copy source and configs
COPY . .

# Install dependencies offline using the cache
RUN pnpm install --offline --frozen-lockfile

# Build the NestJS app (prisma generate runs as part of the build script)
RUN pnpm build

# Inject Debug IDs and upload compiled source maps to Sentry when configured in CI
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""
ARG SENTRY_RELEASE=""
ARG SENTRY_UPLOAD_ENABLED="0"
RUN --mount=type=secret,id=sentry_auth_token \
  if [ "$SENTRY_UPLOAD_ENABLED" = "1" ] && [ -s /run/secrets/sentry_auth_token ] && [ -n "$SENTRY_ORG" ] && [ -n "$SENTRY_PROJECT" ]; then \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)" \
    SENTRY_ORG="$SENTRY_ORG" \
    SENTRY_PROJECT="$SENTRY_PROJECT" \
    npx --yes @sentry/cli@4.6.0 sourcemaps inject ./dist && \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)" \
    SENTRY_ORG="$SENTRY_ORG" \
    SENTRY_PROJECT="$SENTRY_PROJECT" \
    npx --yes @sentry/cli@4.6.0 sourcemaps upload ${SENTRY_RELEASE:+--release "$SENTRY_RELEASE"} ./dist; \
  fi

# Prune dev dependencies for a tiny final image
RUN pnpm prune --prod --ignore-scripts && cp -R node_modules /tmp/node_modules_prod


# STAGE 2: Production
FROM node:22.12.0-bookworm-slim AS production

WORKDIR /app

# Security: Install curl for healthchecks & openssl for Prisma
RUN apt-get update && apt-get install -y --no-install-recommends curl openssl && rm -rf /var/lib/apt/lists/*

# Update corepack and enable pnpm for installing prisma CLI
RUN npm install -g corepack@latest && corepack enable pnpm

# Copy production essentials from builder
COPY --from=builder /app/package.json ./
COPY --from=builder /app/pnpm-lock.yaml ./
COPY --from=builder /tmp/node_modules_prod ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./
COPY --from=builder /app/scripts/run-prisma-migrations.sh ./scripts/run-prisma-migrations.sh

# Install Prisma CLI with the exact same version as @prisma/client.
# A mismatch here can break runtime imports like ".prisma/client/default".
RUN PRISMA_CLIENT_VERSION="$(node -p "require('./node_modules/@prisma/client/package.json').version")" \
  && pnpm add -D "prisma@${PRISMA_CLIENT_VERSION}"

# Copy entrypoint script
COPY --from=builder /app/entrypoint.sh ./
RUN chmod +x entrypoint.sh

# Environment defaults
ENV NODE_ENV=production

# Expose the NestJS port
EXPOSE 3000

# Health check to let Dokploy know the app is actually "Ready"
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:3000/health || exit 1

# Security: Run as non-root user 'node'
USER node

# Start the app. Database migrations run once per deployment.
CMD ["./entrypoint.sh"]