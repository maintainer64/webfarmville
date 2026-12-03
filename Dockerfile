# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24-alpine3.23 AS build
WORKDIR /src
COPY package*.json ./
COPY client/package.json client/
COPY server/package.json server/
COPY shared/package.json shared/
RUN npm ci --no-audit --no-fund
COPY client/ client/
COPY server/ server/
COPY shared/ shared/
COPY tsconfig.base.json .
RUN npm run build && ./node_modules/.bin/esbuild server/src/index.ts \
    --bundle --minify --legal-comments=linked --platform=node --target=node24 --format=esm \
    --banner:js='import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' \
    --outfile=/out/index.mjs

FROM alpine:3.23
RUN apk add --no-cache nodejs \
    && addgroup -S -g 10001 farm && adduser -S -D -H -u 10001 -G farm farm \
    && mkdir /data && chown farm:farm /data
COPY --from=build /out/ /app/server/src/
COPY --from=build /src/client/dist/ /app/client/dist/
COPY LICENSE /app/LICENSE
WORKDIR /app
USER 10001:10001
ENV NODE_ENV=production PORT=3001 FARM_DB=/data/farm.db
EXPOSE 3001
VOLUME ["/data"]
ENTRYPOINT ["/usr/bin/node", "/app/server/src/index.mjs"]
