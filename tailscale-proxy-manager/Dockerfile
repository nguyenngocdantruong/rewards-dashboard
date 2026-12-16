FROM tailscale/tailscale:stable AS tsbin

FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=tsbin /usr/local/bin/tailscale /usr/local/bin/tailscale
COPY --from=tsbin /usr/local/bin/tailscaled /usr/local/bin/tailscaled

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8895
ENV DATA_DIR=/data

COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /data/nodes /data/backups

EXPOSE 8895

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8895) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
