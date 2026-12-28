# ---- Stage 1: build Tic-Tac-Toe React + Vite bundle ----
FROM node:22-alpine AS build
WORKDIR /app
COPY ["21-CICD-Devsecops-GitAction-Argo-Tictoc/package.json", "21-CICD-Devsecops-GitAction-Argo-Tictoc/package-lock.json", "./"]
RUN npm ci
COPY ["21-CICD-Devsecops-GitAction-Argo-Tictoc/", "./"]
RUN npm run test && npm run build

# ---- Stage 2: minimal non-root runtime ----
FROM node:22-alpine
# Pick up patched OS packages (busybox) ahead of the next base-image refresh
RUN apk upgrade --no-cache
ARG GIT_SHA=dev
ARG BUILT_AT=unknown
ENV NODE_ENV=production \
    PORT=8080 \
    GIT_SHA=${GIT_SHA} \
    BUILT_AT=${BUILT_AT}

WORKDIR /srv
COPY ["showcase-gcp/server.mjs", "./server.mjs"]
COPY --from=build /app/dist ./dist
# Strip npm from the runtime image: the app only needs node, and npm bundles vulnerable packages (tar, cross-spawn).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/.package-lock.json /usr/local/bin/npm /usr/local/bin/npx

RUN addgroup -S appgroup && adduser -S appuser -G appgroup && chown -R appuser:appgroup /srv
USER appuser

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server.mjs"]
