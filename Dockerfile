# Use official Node.js 24 LTS slim image (matches engines.node in package.json)
FROM node:24-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3002

# Install native 7zip binary needed by node-7z across architectures
RUN apt-get update \
    && apt-get install -y --no-install-recommends 7zip \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /usr/src/app

# Install production dependencies first for better layer caching
COPY --chown=node:node .npmrc package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy the rest of the application
COPY --chown=node:node . .

RUN mkdir -p logs files public/uploads \
    && chown -R node:node logs files public/uploads

USER node

# Expose the HTTP API port
EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3002) + '/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Start the app
CMD ["node", "./bin/www"]
