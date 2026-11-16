# Multi-stage Dockerfile for RCA 2.0 API Monorepo
FROM node:20-alpine AS base
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
RUN npm install -g npm@latest

# Dependencies stage
FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY api/package.json ./api/

RUN npm ci --workspace=api --workspace=@rca2/contracts

# Builder stage
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/api/node_modules ./api/node_modules

COPY package.json ./
COPY packages/contracts ./packages/contracts
COPY api ./api

# Build contracts package first
RUN npm --prefix packages/contracts run build

# Generate Prisma Client for API
RUN npm --prefix api run prisma:generate

# Build NestJS API
RUN npm --prefix api run build

# Production runner stage
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000

RUN apk add --no-cache openssl dumb-init

# Create non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nestjs

# Copy root and workspace configurations
COPY --from=builder --chown=nestjs:nodejs /app/package.json ./package.json
COPY --from=builder --chown=nestjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nestjs:nodejs /app/packages/contracts ./packages/contracts
COPY --from=builder --chown=nestjs:nodejs /app/api/package.json ./api/package.json
COPY --from=builder --chown=nestjs:nodejs /app/api/node_modules ./api/node_modules
COPY --from=builder --chown=nestjs:nodejs /app/api/dist ./api/dist
COPY --from=builder --chown=nestjs:nodejs /app/api/src/database/prisma ./api/src/database/prisma

USER nestjs

WORKDIR /app/api
EXPOSE 4000

# Container healthcheck targeting the NestJS health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4000/api/v1/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)});"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/main"]

