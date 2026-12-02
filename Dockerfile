FROM node:22-bookworm-slim

WORKDIR /app

# Install production dependencies first for better layer caching
COPY package*.json ./
RUN npm ci --omit=dev

# Install Chromium and its required Linux OS dependencies
RUN npx playwright install --with-deps chromium

# Copy application source
COPY . .

RUN mkdir -p reports screenshots logs

ENV NODE_ENV=production
ENV HEADLESS=true
ENV MAX_CONCURRENCY=1
ENV PORT=3000

EXPOSE 3000

CMD ["node", "scripts/server.js"]
