# Multi-stage build for the self-hosted Clerq instance.
# - builder: full workspace, used for next build and as the one-shot
#   migration runner in docker-compose (it has drizzle-kit and the
#   migrations folder).
# - runner: minimal production image from Next.js standalone output.
#
# The Node image is pinned to a digest, so the same commit builds on the same
# base. Dependabot raises it; both lines must stay the same.

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Node 25+ no longer ships corepack, so install it from npm. It still reads
# the pnpm version from package.json's packageManager field.
RUN npm install -g corepack@0.36.0 && corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build
# Bundle the runtime migrator to a single dependency-light migrate.mjs (pg is
# left external; it is already in the standalone output). Run on boot.
RUN pnpm build:migrator
# Same bundling for the platform-admin bootstrap. The standalone runner has no
# workspace tooling (no pnpm deps, no tsx), so the tsx `pnpm admin:grant` path
# can't run there; this ships a dependency-light grant-admin.mjs operators run
# with `docker compose exec app node grant-admin.mjs <email>`.
RUN pnpm build:grant-admin
# And for turning off a lost second step (#7838), run the same way.
RUN pnpm build:second-step-off

# Starts from the plain Node image, not from base: the app never runs a package
# manager, so corepack stays in the build stages.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner
WORKDIR /app
# Set by the release workflow from the pushed git tag (e.g. "1.3.1", no "v"
# prefix - see .github/workflows/release.yml). Empty for a local/source
# build, which the update checker treats as "unknown" and never prompts for.
ARG CLERQ_VERSION=""
ENV CLERQ_VERSION=$CLERQ_VERSION
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Alpine fixes the Node image doesn't have yet. Keep this below CLERQ_VERSION:
# the new version on each release is what stops the build cache from reusing an
# old upgrade. npm goes because its bundled packages only add scan findings, so
# inside the container there is no npm or pnpm: run things with node.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
# Runtime migrations: the bundled migrator plus the SQL it applies. The
# entrypoint runs them before the server starts, so the image self-migrates.
COPY --from=builder --chown=nextjs:nodejs /app/migrate.mjs ./migrate.mjs
COPY --from=builder --chown=nextjs:nodejs /app/db/migrations ./db/migrations
# Platform-admin bootstrap, run on demand (not on boot):
#   docker compose exec app node grant-admin.mjs <email>
COPY --from=builder --chown=nextjs:nodejs /app/grant-admin.mjs ./grant-admin.mjs
COPY --from=builder --chown=nextjs:nodejs /app/turn-off-second-step.mjs ./turn-off-second-step.mjs
COPY --chown=nextjs:nodejs docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh
USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENTRYPOINT ["./docker-entrypoint.sh"]
