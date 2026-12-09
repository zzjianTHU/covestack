FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY dist ./dist
ENV PORT=4323
EXPOSE 4323
CMD ["node", "dist/index.js"]
