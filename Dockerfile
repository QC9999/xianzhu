FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -i https://mirrors.huaweicloud.com/repository/pypi/simple -r requirements.txt

COPY app.py .
COPY static ./static

ENV PORT=10000
EXPOSE 10000
CMD ["sh", "-c", "exec gunicorn --bind 0.0.0.0:${PORT:-10000} --workers 1 --threads 16 --timeout 120 --keep-alive 75 --access-logfile - app:app"]
