FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    TZ=Asia/Kolkata \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    DATA_DIR=/app/data \
    PORT=3000

# Works natively on both linux/arm64 (Oracle VM.Standard.A1.Flex) and linux/amd64.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      ca-certificates \
      fonts-liberation \
      fonts-dejavu-core \
      tini \
      tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=5m --timeout=10s --start-period=3m --retries=3 \
  CMD node -e "const fs=require('fs');const p='/app/data/heartbeat.json';const maxMs=((parseInt(process.env.INTERVAL_MINUTES,10)||30)+20)*60*1000;const h=JSON.parse(fs.readFileSync(p,'utf8'));if(Date.now()-h.ts>maxMs)process.exit(1);"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
