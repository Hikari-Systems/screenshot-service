FROM node:22 AS builder

WORKDIR /app

# RUN npm set registry https://registry.npmjs.org
COPY package.json /app/package.json
COPY package-lock.json /app/package-lock.json
COPY .npmrc /app/.npmrc
RUN --mount=type=secret,id=ghapikey,required \
    export GH_API_KEY="$(cat /run/secrets/ghapikey)"; \ 
    echo "//npm.pkg.github.com/:_authToken=${GH_API_KEY}" >> ~/.npmrc
RUN npm ci

COPY .eslintrc.json .eslintignore .prettierrc .prettierignore tsconfig.json config.json /app/
COPY lib /app/lib
COPY __tests__ /app/__tests__

RUN npm run build

COPY esbuild.config.js /app/esbuild.config.js
RUN npm run build:esbuild

COPY static /app/static

RUN apt-get update && apt-get install -y libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libxkbcommon0 libatspi2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2
RUN npx playwright install chromium

# --- Runtime image ---
FROM debian:12-slim

WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
    wget \
    ca-certificates \
    fonts-liberation \
    libappindicator3-1 \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libnspr4 \
    libnss3 \
    libx11-xcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    xdg-utils \
    --no-install-recommends
RUN apt-get clean && rm -rf /var/lib/apt/lists/*
    
# Copy only the node binary and required assets
COPY --from=builder /root/.cache/ms-playwright /ms-playwright
COPY --from=builder /usr/local/bin/node /app/node
COPY --from=builder /app/dist/* /app/dist/
COPY --from=builder /app/static /app/static
COPY --from=builder /app/config.json /app/config.json
COPY --from=builder /app/node_modules/playwright-core /app/node_modules/playwright-core
RUN echo '{ "name": "screenshot-service", "version": "develop" }' > /package.json

USER nobody
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

CMD ["/app/node", "/app/dist/server.bundle.js"]