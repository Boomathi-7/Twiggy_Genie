FROM node:22-alpine
WORKDIR /app
ENV PORT=3000 HOST=0.0.0.0 NODE_ENV=production
COPY backend/package*.json ./
RUN npm ci --include=dev
COPY backend/prisma ./prisma
COPY backend/src ./src
COPY backend/tsconfig.json ./
COPY dataset /app/dataset
RUN npx prisma generate && npm run build
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["sh", "-c", "npx prisma migrate deploy && npm run db:seed && npm start"]
