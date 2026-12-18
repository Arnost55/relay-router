# syntax=docker/dockerfile:1

# ---- deps -----------------------------------------------------------------
FROM oven/bun:1.4-alpine AS deps
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production

# ---- runtime --------------------------------------------------------------
FROM oven/bun:1.4-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=4000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /data && chown -R bun:bun /data /app

USER bun
EXPOSE 4000

# /readyz verifies the database is readable, writable (BEGIN IMMEDIATE) and
# DATA_DIR is writable, unlike /health which only reports the process is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
  CMD bun -e 'const p=process.env.PORT||4000;fetch("http://127.0.0.1:"+p+"/readyz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'

STOPSIGNAL SIGTERM

CMD ["bun", "run", "src/index.ts"]
