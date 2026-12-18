# Base image pinned by digest (index of all platforms): two builds of the
# same commit start from the same bytes, and Dependabot (docker) proposes
# each new digest in a pull request (EV-75 lot 4, ADR-0135)
# Build stage: the development dependencies compile the code, then leave
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build

WORKDIR /variaMosAdminService
# Dependencies first: a change of the source code reuses this layer
COPY ./package.json ./package-lock.json ./
# No lifecycle script of the dependencies runs; bcrypt ships its prebuilt
# binaries, musl included
RUN npm ci --ignore-scripts

COPY ./tsconfig.prod.json ./tsconfig.json ./build.ts ./
COPY ./src ./src
RUN npm run build && npm prune --omit=dev

# Run stage: the compiled code and the production dependencies only (T-30)
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# npm and npx only install packages: the service starts with node and its
# health check uses wget, and no command runs them in the container (server,
# kit, CI, real e2e). They leave the run stage, with the tar that npm ships
# and its 22 high flaws (2026-12-17). node:26 ships neither corepack nor
# yarn: the build fails if a new digest brings one of them back or moves npm,
# so that this list is looked at again
RUN rm -r /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
  && rmdir /usr/local/lib/node_modules \
  && [ -z "$(find /usr/local/bin /opt -maxdepth 1 -name 'corepack' -o -name 'yarn*')" ]

WORKDIR /variaMosAdminService
COPY --from=build /variaMosAdminService/package.json ./package.json
COPY --from=build /variaMosAdminService/node_modules ./node_modules
COPY --from=build /variaMosAdminService/dist ./dist

# The variables come from the container, never from a file in the image (EV-69)
ENV NODE_ENV=production

# Not root (EV-71 lot 5): Docker is reached through the socket proxy, and the
# JWT key and the uploads directory are readable and writable by uid 1000. The
# server mounts its own uploads directory over this one
RUN mkdir -p dist/public/uploads && chown node:node dist/public/uploads
USER node

EXPOSE 4000

# Health of the container, seen by Docker and by "docker compose up --wait"
# (SPC-2026-11-18-001, lot A2). /health also checks the database
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["sh", "-c", "wget -q -O /dev/null http://127.0.0.1:${PORT:-4000}/health"]

# The commit the image is built from, given by /health and /version (EV-148,
# INF-10). The workflows pass it; a build without it answers "unknown". Last,
# so that the layers above stay in the cache from one commit to the next
ARG GIT_SHA=""
ENV APP_VERSION=$GIT_SHA

# node itself, not npm: as process 1 it gets the SIGTERM of docker stop and
# shuts down cleanly (ADM-N21). The same command as the "start" script of
# package.json, which a test keeps equal
CMD ["node", "--env-file-if-exists=env/production.env", "./dist/index.js", "--env=production"]
