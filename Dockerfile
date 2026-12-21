# Railway reads this file to build and start Nexus from source.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production NEXUS_DATA_DIR=/data NEXUS_HTTP_HOST=0.0.0.0 NEXUS_HTTP_PORT=8787
COPY --from=build /app/dist/nexus-server.mjs ./nexus-server.mjs
EXPOSE 8787
# FIRECRAWL_API_KEY and NEXUS_HTTP_AUTH_TOKEN are set in Railway's Variables tab, never here.
CMD ["node", "nexus-server.mjs", "--http"]
