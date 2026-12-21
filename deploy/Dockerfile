# NORDbrise manager (Control Center, orchestration, cloud tasks). No GPU, no local model.
# Build from the repository root: docker compose -f deploy/compose.yaml build
# Pinned by digest (tag kept for readability); Dependabot (docker) proposes updates.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# tar: backups; git: GitHub handoff checks. Nothing else.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tar git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 nordbrise-manager \
 && groupadd --system --gid 10003 nordbrise-projects \
 && useradd --system --uid 10001 --gid 10001 --groups nordbrise-projects --home-dir /data/home --no-create-home nordbrise-manager

WORKDIR /app
COPY --chown=root:root . /app

ENV NODE_ENV=production \
    NORDBRISE_MANAGER_DIR=/data/central \
    HOME=/data/home

USER 10001:10001
EXPOSE 4780
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4780/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "bin/manager.mjs", "serve", "--port", "4780", "--host", "0.0.0.0"]
