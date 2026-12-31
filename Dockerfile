# Thryft Shop - container image (used by Fly.io and any Docker host)

# Stage 1: build the React frontend (Vite outputs static files to dist/).
FROM node:22-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend ./
# Vite bakes VITE_* in at build time. A crash reported from the browser sends
# a MINIFIED stack (no source maps are emitted), so the only way to resolve it
# later is to know which bundle it came from. Same sha stage 2 stamps on
# /api/health, so the two agree about what is running.
ARG GIT_SHA=""
ENV VITE_BUILD_SHA=$GIT_SHA
RUN npm run build

# Stage 2: the Python backend serves the API + the built frontend.
FROM python:3.11-slim

# Pillow 11 ships manylinux wheels, so no system build deps are needed.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=8080

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Which commit this image was built from. Deploys report success on the
# workflow side while the running code is something else -- a poisoned builder
# cache did exactly that here before (see the builder-destroy in git history) --
# and there was no way to ask the app what it was running. /api/health reports
# this, so "is production current?" is one field instead of an investigation.
# After the dependency install, so a new commit never invalidates that layer.
ARG GIT_SHA=""
ENV BUILD_SHA=$GIT_SHA

COPY backend ./backend
COPY --from=frontend /app/frontend/dist ./frontend/dist
# The revision set travels with the code that expects it, so the cutover from
# create_all is `alembic stamp head` then `alembic upgrade head` run against
# the machine, rather than a redeploy carrying a script that is not there.
# Nothing on the boot path reads these; see alembic/env.py.
COPY alembic.ini ./alembic.ini
COPY alembic ./alembic
# The operator scripts, for the same reason. grant_superadmin.py is the only
# way a superadmin is made and says to run it under `fly ssh console`, and
# migrate_session_ids.py works on the /data volume -- neither can be run from
# anywhere else, and neither was in the image. Small, and never on a request
# path.
COPY scripts ./scripts

EXPOSE 8080

# --proxy-headers + trusted forwarded IPs so request.base_url is the public
# https origin behind Fly's proxy (needed so eBay can fetch image URLs).
#
# `exec`, so the stop signal reaches the server. /bin/sh here is dash, which
# runs a lone -c command as a child and waits for it: SIGINT (Fly's default
# kill signal) is held until that child exits, which it never does because it
# never hears the signal, and SIGTERM ends the shell alone. Either way the
# server ran on until the platform's SIGKILL and never ran its shutdown (the
# error-log flush, the clean-stop marker a resumed batch depends on).
# --timeout-graceful-shutdown bounds how long it then waits for requests still
# open (a phone half-way through an upload) before that shutdown: whole
# seconds, and it has to fit inside fly.toml's kill_timeout together with
# SHUTDOWN_GRACE_S. See docs/RUNBOOK.md, "Stopping and deploying".
CMD ["sh", "-c", "exec uvicorn backend.main:app --host 0.0.0.0 --port ${PORT:-8080} --proxy-headers --forwarded-allow-ips='*' --timeout-graceful-shutdown ${UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN:-3}"]
