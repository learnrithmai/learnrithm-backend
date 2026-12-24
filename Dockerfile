# syntax=docker/dockerfile:1
#
# Image for the Express backend, built for Cloudflare Containers.
# Cloudflare builds this image from linux/amd64 builders, so the Prisma engine
# architecture matches the runtime. If you ever build locally and push to a
# registry instead, use:  docker buildx build --platform linux/amd64 ...

# ---------- Build stage ----------
# Install ALL deps (devDeps include the prisma CLI + tsup), then build.
# `npm run build` runs `prisma generate` (-> node_modules/.prisma/client) and
# `tsup src` (-> dist/).
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
# npm install (not ci) reconciles the lockfile, tolerating stale entries in it.
RUN npm install --no-audit --no-fund

# .dockerignore keeps node_modules / dist / .env* / .git out of the context.
COPY . .
RUN npm run build

# ---------- Runtime stage (lean) ----------
# Production deps only; carry over the generated Prisma client from the builder.
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080

COPY package.json package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# The Prisma client (engine + generated models) is produced by `prisma generate`
# in the builder stage and lives under node_modules/.prisma. Bring it into the
# lean runtime image so @prisma/client (installed above) can use it.
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma

# yt-dlp — primary YouTube search backend (youtubeService.ts). Self-contained
# static linux binary (no Python needed). Pinned to a known-good release; bump
# occasionally so it keeps up with YouTube-side changes.
ADD https://github.com/yt-dlp/yt-dlp/releases/download/2026.08.19/yt-dlp_linux /usr/local/bin/yt-dlp
RUN chmod a+rx /usr/local/bin/yt-dlp

# Express listens on 0.0.0.0:${PORT} (server.ts). Container defaultPort must match.
EXPOSE 8080

# Run as the non-root `node` user that ships with node:20-slim. The app writes
# multer temp files to the OS temp dir (/tmp), which is world-writable.
USER node
# Source maps: incident stack frames point at src/*.ts lines, not the bundle.
CMD ["node", "--enable-source-maps", "dist/server.js"]
