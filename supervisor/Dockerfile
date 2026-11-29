FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY pyproject.toml circuit_breakers.py ./
RUN pip install --no-cache-dir . \
    && useradd --create-home --shell /bin/false supervisor

USER supervisor

CMD ["python", "-c", "import circuit_breakers; print('Plane 2 supervisor circuit breakers ready.')"]
