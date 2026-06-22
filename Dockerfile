FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src/ ./src/
COPY public/ ./public/

# Install dev deps for building, then remove
RUN npm install && npm run build && npm prune --omit=dev

EXPOSE 3456

CMD ["node", "dist/web-server.js"]
