FROM node:22.24.0-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node_runtime

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node_runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version \
    && apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY .npmrc package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild re2 --ignore-scripts=false

COPY supervisor/pyproject.toml /app/supervisor/pyproject.toml
COPY supervisor /app/supervisor
RUN pip install --no-cache-dir -e "/app/supervisor[dev,agent]"

COPY tsconfig.json vitest.config.ts ./
COPY src /app/src
COPY tests /app/tests
COPY infra /app/infra
COPY public /app/public
COPY config /app/config
COPY docs /app/docs
COPY scripts /app/scripts
COPY SECURITY.md /app/SECURITY.md
COPY data/paidmcp_test_fixture.sqlite data/paidmcp_test_fixture.manifest.json /app/data/

RUN printf 'node_modules/\n__pycache__/\n.pytest_cache/\n*.pyc\ndist/\ncoverage/\n' > /app/.gitignore \
    && git init -b main \
    && git config user.email "supervisor@paidmcp.dev" \
    && git config user.name "PaidMCP Supervisor" \
    && git add -A \
    && git commit -m "chore: plane2 container baseline" \
    && useradd --create-home --shell /bin/false supervisor \
    && chown -R supervisor:supervisor /app

USER supervisor

CMD ["python", "-m", "supervisor.runner"]
