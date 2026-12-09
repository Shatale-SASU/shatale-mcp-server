# The HOSTED server (SHATALE_MCP_HOSTED=1): the one Shatale runs behind its load balancer.
# The npm package is how everybody else runs this server; this image is not published anywhere.
#
# Everything secret comes from the environment at run time and nothing secret is in the image:
#   SHATALE_MCP_TLS_CERT / SHATALE_MCP_TLS_KEY        the PEM pair it serves HTTPS with
#   SHATALE_MCP_CLIENT_CERT / SHATALE_MCP_CLIENT_KEY  the PEM pair it presents to the Shatale API (mutual TLS)
#   SHATALE_MCP_SERVICE_IDENTITY                      its identity towards the Shatale API
# plus SHATALE_MCP_PUBLIC_URL, SHATALE_MCP_AUTHORIZATION_SERVER and SHATALE_API_URL. Without any of them the
# process refuses to start and says which one is missing (README, "Hosted mode").

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production \
    SHATALE_MCP_HOSTED=1 \
    SHATALE_MCP_TRANSPORT=http \
    SHATALE_MCP_HTTP_HOST=0.0.0.0 \
    SHATALE_MCP_HTTP_PORT=9443
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
# The image's own user, not root. Nothing under /app is writable by it.
USER node
EXPOSE 9443
# /healthz over the server's own TLS. Its certificate may be self-issued, so this probe does not verify it: it
# asks only whether the listener answers.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('node:https').get({host:'127.0.0.1',port:process.env.SHATALE_MCP_HTTP_PORT||9443,path:'/healthz',rejectUnauthorized:false,timeout:4000},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))"
CMD ["node", "dist/index.js"]
