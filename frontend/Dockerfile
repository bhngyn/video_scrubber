FROM node:20-alpine

WORKDIR /app

# Install deps first for layer caching.
COPY frontend/package.json frontend/package-lock.json* ./
RUN npm install

# Source is bind-mounted in compose. For non-compose builds, copy.
COPY frontend ./

EXPOSE 5173
