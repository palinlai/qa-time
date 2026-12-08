FROM node:22-alpine

WORKDIR /app

COPY package.json server.mjs ./
COPY public ./public

RUN mkdir -p /app/data/rooms && chown -R node:node /app

USER node

ENV PORT=3000 \
    NODE_ENV=production \
    DATA_DIR=/app/data/rooms

EXPOSE 3000

CMD ["node", "server.mjs"]
