FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

WORKDIR /app

COPY . /app/supervisor/
RUN pip install --no-cache-dir /app/supervisor \
    && useradd --create-home --shell /bin/false supervisor \
    && chown -R supervisor:supervisor /app

USER supervisor

CMD ["python", "-m", "supervisor.runner"]
