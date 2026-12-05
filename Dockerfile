# Chia — single-container deployment.
#
#   docker build -t chia .
#   docker run -d -p 8080:8080 -v chia-data:/app/data --name chia chia
#
# Zero native dependencies (node:sqlite is built in), so the image needs no
# compiler toolchain. Persistent state lives entirely in /app/data (SQLite
# WAL + the KEK) — mount a volume there or you lose it with the container.
# Configure via env: PORT, JIRASHEETS_JIRA_URL, JIRASHEETS_JIRA_PAT,
# JIRASHEETS_GIT_TOKEN, JIRASHEETS_ADMIN_PASSWORD, … (see src/server/env.ts).
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production PORT=8080 JIRASHEETS_DATA_DIR=/app/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY config ./config
COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app
USER node
VOLUME /app/data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "--no-warnings=ExperimentalWarning", "--experimental-strip-types", "src/server/index.ts"]
