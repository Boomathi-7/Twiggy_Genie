FROM node:22-alpine
WORKDIR /app
ENV DATABASE_URL="file:./dev.db" PORT=3000 NODE_ENV=production
COPY backend/package*.json ./
RUN npm ci
COPY backend/prisma ./prisma
COPY backend/src ./src
COPY backend/tsconfig.json ./
COPY dataset /dataset
RUN npx prisma generate && npm run build
EXPOSE 3000
CMD ["sh", "-c", "npx prisma db push && npm run db:seed && npm start"]
