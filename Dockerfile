FROM node:22-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci || npm install
COPY src ./src
RUN npm run build

FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY --from=builder /app/dist ./dist
COPY public ./public

RUN addgroup -S paidmcp && adduser -S paidmcp -G paidmcp
USER paidmcp

EXPOSE 8080
CMD ["node", "dist/index.js"]
