FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --chown=node:node package*.json ./
RUN npm install --omit=dev && npm cache clean --force && chown -R node:node /app

COPY --chown=node:node index.js persona.txt ./

USER node

CMD ["node", "index.js"]
