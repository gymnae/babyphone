# Node, pinned by digest (Dependabot keeps it current).
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
RUN groupadd -g 10001 babyphone && useradd -u 10001 -g babyphone -m -s /usr/sbin/nologin babyphone \
    && mkdir -p /app/data && chown 10001:10001 /app/data
# Retired rooms, push subscriptions and the push signing keys. Mount a volume here to keep them.
ENV DATA_DIR=/app/data
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
