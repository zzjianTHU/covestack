FROM node:22-alpine AS build
WORKDIR /app/packages/relay
COPY packages/relay/package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.base.json /app/
COPY packages/relay/tsconfig.json ./
COPY packages/relay/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/packages/relay/package.json ./
COPY --from=build /app/packages/relay/node_modules ./node_modules
COPY --from=build /app/packages/relay/dist ./dist
USER node
EXPOSE 8787
CMD ["node", "dist/cli.js"]
