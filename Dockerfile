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

# --- Runtime image ---
FROM debian:12-slim

WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
    ca-certificates \
    --no-install-recommends
RUN apt-get clean && rm -rf /var/lib/apt/lists/*

# Copy the Lightpanda browser binary
COPY --from=builder /root/.cache/lightpanda-node/lightpanda /lightpanda-browser/lightpanda
RUN chmod +x /lightpanda-browser/lightpanda

# Copy only the node binary and required assets
COPY --from=builder /usr/local/bin/node /app/node
COPY --from=builder /app/dist/* /app/dist/
COPY --from=builder /app/static /app/static
COPY --from=builder /app/config.json /app/config.json
COPY --from=builder /app/node_modules/playwright-core /app/node_modules/playwright-core
RUN echo '{ "name": "screenshot-service", "version": "develop" }' > /package.json

USER nobody
ENV LIGHTPANDA_EXECUTABLE_PATH=/lightpanda-browser/lightpanda

CMD ["/app/node", "/app/dist/server.bundle.js"]
