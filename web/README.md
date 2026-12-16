# Changent public website

This directory is the separate static promotional and documentation site for Changent. It never mounts `/data`, keys, host projects, the application Compose file, or the Docker socket, and it does not call the application runtime.

## Local development

```bash
cd web
cp .env.example .env
docker compose -f docker-compose.dev.yml up --build
# or with Node.js 22:
cd next-app && npm ci && npm run dev
```

The site publishes on loopback only at `http://127.0.0.1:3001` by default (override `WEB_PORT`).

## Production

```bash
cd web
docker compose -f docker-compose.prod.yml up --build -d
```

Production builds Next.js standalone output in a multi-stage image and runs as a non-root user without source bind mounts. Public configuration is limited to `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_GITHUB_URL`, and `NEXT_PUBLIC_DOWNLOAD_URL`; the defaults point at `https://github.com/tellscode/changent` and its latest release.

## Checks

```bash
cd next-app
npm run lint
npm run typecheck
npm run build
npm run test
npx playwright install chromium # once
npm run test:e2e
```

Root convenience targets delegate only to this site: `make site-dev`, `make site-build`, `make site-up`, `make site-down`, `make site-test`.
