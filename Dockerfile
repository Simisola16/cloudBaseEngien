FROM node:24-alpine AS builder
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat
COPY package.json tsconfig.base.json ./
COPY shared/package.json ./shared/package.json
COPY config/package.json ./config/package.json
COPY security/package.json ./security/package.json
COPY auth/package.json ./auth/package.json
COPY database/package.json ./database/package.json
COPY providers/package.json ./providers/package.json
COPY billing/package.json ./billing/package.json
COPY api/package.json ./api/package.json
COPY worker/package.json ./worker/package.json
RUN npm install --no-audit --no-fund --workspaces --include-workspace-root
COPY shared ./shared
COPY config ./config
COPY security ./security
COPY auth ./auth
COPY database ./database
COPY providers ./providers
COPY billing ./billing
COPY api ./api
COPY worker ./worker
RUN npm run db:generate && npm run build:packages && npm run build:api

FROM node:24-alpine AS runner
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat wget
ENV NODE_ENV=production
RUN addgroup -S cloudbase && adduser -S cloudbase -G cloudbase
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/config ./config
COPY --from=builder /app/security ./security
COPY --from=builder /app/auth ./auth
COPY --from=builder /app/database ./database
COPY --from=builder /app/providers ./providers
COPY --from=builder /app/billing ./billing
COPY --from=builder /app/api ./api
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh
USER cloudbase
EXPOSE 4000
HEALTHCHECK --interval=20s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-4000}/health" || exit 1
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
