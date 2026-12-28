FROM node:24-slim
WORKDIR /app
COPY src ./src
COPY hub ./hub
COPY reader/spodb-reader.html ./reader/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATA_DIR=/data
# A new disk belongs to root, and the hub should not run as root.
CMD ["sh", "-c", "mkdir -p /data && chown -R node:node /data && exec setpriv --reuid=node --regid=node --init-groups node src/host.mjs"]
