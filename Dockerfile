# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS builder
WORKDIR /build
ENV npm_config_update_notifier=false
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/server packages/server
COPY packages/web packages/web
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runner
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app
RUN groupadd --system --gid 10001 changent \
  && useradd --system --uid 10001 --gid changent --home-dir /app --shell /usr/sbin/nologin changent \
  && mkdir -p /app/config /data /targets \
  && chown -R changent:changent /app /data /targets
COPY --from=builder --chown=changent:changent /build/node_modules ./node_modules
COPY --from=builder --chown=changent:changent /build/package.json ./package.json
COPY --from=builder --chown=changent:changent /build/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=changent:changent /build/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=changent:changent /build/packages/server/package.json ./packages/server/package.json
COPY --from=builder --chown=changent:changent /build/packages/server/dist ./packages/server/dist
COPY --from=builder --chown=changent:changent /build/packages/web/dist ./packages/web/dist
USER changent
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "packages/server/dist/index.js"]
