FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    BIND_HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app
COPY app/ ./
RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 3000
CMD ["node", "server.cjs"]
