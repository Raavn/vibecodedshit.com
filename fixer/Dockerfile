# The fix runner for Cloud Run Jobs. Built on health:1.0, so every scan step runs with the same pinned toolchain as a
# Docker scan, as subprocesses of the unprivileged `sandbox` user (there is no Docker inside Cloud Run).
# Build context: the repository root. Build: see cloudbuild.yaml.
ARG HEALTH_IMAGE=health:1.0
FROM ${HEALTH_IMAGE}

# /work is health's step directory: the direct runner points it at each step's copy, so it must not be a real directory.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin sandbox \
 && rmdir /work

WORKDIR /app
COPY health/package.json health/package-lock.json health/
RUN npm ci --prefix health --ignore-scripts
COPY fixer/package.json fixer/package-lock.json fixer/
RUN npm ci --prefix fixer --ignore-scripts
COPY health/ health/
COPY fixer/ fixer/

ENV FIXER_IN_CONTAINER=1 \
    HEALTH_PACKAGE_CACHE=/var/cache/fixer-packages \
    NODE_ENV=production
# Root: the runner needs it to drop each step to the sandbox user and to chown step directories.
CMD ["npm", "--prefix", "fixer", "run", "fix"]
