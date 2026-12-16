FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder

WORKDIR /app
COPY .npmrc package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts && npm rebuild re2 --ignore-scripts=false
COPY src ./src
RUN npm run build

FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    HTTP_MAX_RETRIES=0 \
    SNAPSHOT_SQLITE_PATH=/app/data/paidmcp.sqlite \
    SNAPSHOT_MANIFEST_PATH=/app/data/snapshot_manifest.json \
    LEDGER_LOCAL_PATH=/tmp/paidmcp_ledger.jsonl

COPY .npmrc package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm rebuild re2 --ignore-scripts=false && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY public ./public

RUN mkdir -p /app/data \
    && addgroup -S -g 1001 paidmcp && adduser -S -u 1001 -G paidmcp paidmcp \
    && chown -R paidmcp:paidmcp /app
USER 1001:1001

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/main.js"]
