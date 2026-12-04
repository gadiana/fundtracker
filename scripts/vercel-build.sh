#!/bin/sh
# Vercel's build: database migrations (over the direct, unpooled connection), then the apps.
# With SEED_SAMPLE_DATA=true set in the project, the sample data is added too (safe to repeat).
set -e
DB_URL="${DATABASE_URL_UNPOOLED:-$DATABASE_URL}"
DATABASE_URL="$DB_URL" npm run db:migrate
if [ "$SEED_SAMPLE_DATA" = "true" ]; then
  DATABASE_URL="$DB_URL" npm run db:seed
  # payments and fund requests, once the adviser has signed up (skipped when there are payments)
  DATABASE_URL="$DB_URL" npm run db:sample || echo "Sample transactions failed; the deploy goes on."
fi
npm run build
