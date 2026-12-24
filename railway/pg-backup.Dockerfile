# The backup cron needs pg_dump at least as new as the database server; Debian's own package is older.
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-client-18 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY portal/package.json ./portal/package.json
RUN npm ci --omit=dev --workspace=@tca/school
COPY scripts/cron ./scripts/cron
CMD ["node", "--experimental-strip-types", "scripts/cron/pg-backup.mjs"]
