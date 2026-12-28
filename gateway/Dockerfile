# once-gateway in one small image: docker build -t once-gateway gateway/
FROM node:24-alpine
WORKDIR /app
COPY once-gateway.ts search.ts mcp.ts ./
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8300
ENV NODE_NO_WARNINGS=1
HEALTHCHECK --interval=5s --timeout=3s CMD wget -qO- http://127.0.0.1:8300/_once/health || exit 1
# Arguments after the image name are added, for example: --upstream https://api.example.com
ENTRYPOINT ["node", "/app/once-gateway.ts", "--listen", "0.0.0.0:8300", "--db", "/data/once.db"]
