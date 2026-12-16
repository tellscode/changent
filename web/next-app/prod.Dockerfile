FROM node:22-bookworm-slim AS builder
WORKDIR /build
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
RUN groupadd --system --gid 10001 site && useradd --system --uid 10001 --gid site --home-dir /app --shell /usr/sbin/nologin site
COPY --from=builder --chown=site:site /build/.next/standalone ./
COPY --from=builder --chown=site:site /build/.next/static ./.next/static
COPY --from=builder --chown=site:site /build/public ./public
USER site
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
