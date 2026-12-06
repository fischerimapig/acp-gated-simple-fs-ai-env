# Environment image: a plain Linux userland + node + envd. No AI code, no credentials.
# Build from the repository root after `npm run build`:
#   docker build -f images/envd/Dockerfile -t acpg-envd:latest .
FROM node:22-bookworm-slim
# Tools the AI may use inside the environment. Pass --build-arg PACKAGES="" for a minimal image.
ARG PACKAGES="bash ca-certificates git procps ripgrep"
RUN if [ -n "$PACKAGES" ]; then apt-get update \
 && apt-get install -y --no-install-recommends $PACKAGES \
 && rm -rf /var/lib/apt/lists/*; fi
COPY packages/envd/dist/envd.mjs /opt/envd/envd.mjs
RUN mkdir -p /workspace && chown node:node /workspace
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
