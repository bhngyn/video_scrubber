FROM node:20-alpine

WORKDIR /app

# Install deps first for layer caching. ``npm ci`` is the deterministic install
# that respects package-lock.json exactly — required so a colleague unpacking
# the dist tarball months later reproduces the same build.
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

# Source is bind-mounted in compose. For non-compose builds, copy.
COPY frontend ./

EXPOSE 5173
