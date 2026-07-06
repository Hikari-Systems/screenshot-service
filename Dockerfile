FROM node:22 AS builder

WORKDIR /app

# RUN npm set registry https://registry.npmjs.org
COPY package.json /app/package.json
COPY package-lock.json /app/package-lock.json
COPY .npmrc /app/.npmrc
RUN npm ci

COPY .eslintrc.json .eslintignore .prettierrc .prettierignore tsconfig.json config.json /app/
COPY lib /app/lib
COPY __tests__ /app/__tests__

RUN npm run build

COPY esbuild.config.js /app/esbuild.config.js
RUN npm run build:esbuild

COPY static /app/static

# Download the Chromium build matching the pinned Playwright. The system libraries
# it needs are installed in the runtime stage below via `playwright install-deps`,
# which Playwright keeps in sync with each Chromium version — no hand-maintained apt
# list to silently drift (and break launch) on a Chromium bump.
RUN npx playwright install chromium

# --- Runtime image ---
FROM debian:12-slim

WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# USER nobody's home is /nonexistent (read-only). Chromium derives its crashpad DB and
# fontconfig cache from $HOME and SIGTRAPs on launch when it can't write there
# ("chrome_crashpad_handler: --database is required"). /tmp is writable (a tmpfs at
# runtime), so point HOME at it.
ENV HOME=/tmp

# node + playwright-core are needed to run `playwright install-deps`, which installs
# exactly the system libraries this Chromium build requires. Letting Playwright pick
# the package list keeps it in sync across Chromium bumps instead of a hand-curated
# apt list that drifts. ca-certificates + fonts are added on top for HTTPS fetches
# and text rendering.
COPY --from=builder /usr/local/bin/node /app/node
COPY --from=builder /app/node_modules/playwright-core /app/node_modules/playwright-core
COPY --from=builder /root/.cache/ms-playwright /ms-playwright
RUN apt-get update \
    && /app/node /app/node_modules/playwright-core/cli.js install-deps chromium \
    && apt-get install -y --no-install-recommends ca-certificates fonts-liberation tini \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist/* /app/dist/
COPY --from=builder /app/static /app/static
COPY --from=builder /app/config.json /app/config.json
RUN echo '{ "name": "screenshot-service", "version": "develop" }' > /package.json

USER nobody

# tini as PID 1 reaps the Chromium helper processes Playwright leaves reparented to
# init when a browser is closed. Without an init, `node` (the app) never wait()s
# them, so they accumulate as zombies until the container's pids cgroup cap is hit
# and every subsequent chromium launch fails with `spawn ... EAGAIN`. `-g` forwards
# signals to the whole process group for a clean shutdown.
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/app/node", "/app/dist/server.bundle.js"]