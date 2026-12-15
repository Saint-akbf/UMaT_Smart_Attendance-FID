# Optional: for Fly.io, Railway or any Docker host. Mount a volume at /data to keep the database.
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=8080 DB_PATH=/data/attendance.db
EXPOSE 8080
CMD ["node", "server.js"]
