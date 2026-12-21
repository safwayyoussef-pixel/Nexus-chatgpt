# Hosted Nexus (streamable-HTTP MCP) for ChatGPT web/mobile. Build context = the unzipped Nexus-ChatGPT-Plugin folder.
FROM node:22-slim
ENV NODE_ENV=production NEXUS_DATA_DIR=/data NEXUS_HTTP_HOST=0.0.0.0 NEXUS_HTTP_PORT=8787
WORKDIR /app
COPY server/nexus-server.mjs server/nexus-server.mjs
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# NEXUS_HTTP_AUTH_TOKEN is mandatory because the server binds 0.0.0.0; supply it and FIRECRAWL_API_KEY at runtime (never bake them in).
CMD ["node", "server/nexus-server.mjs", "--http"]
