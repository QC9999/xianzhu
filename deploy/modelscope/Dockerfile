FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=7860

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --prefer-binary -i https://mirrors.huaweicloud.com/repository/pypi/simple -r requirements.txt

COPY app.py .
COPY kugou_diag.py .
COPY static ./static

# ModelScope Docker 创空间要求固定监听 0.0.0.0:7860
EXPOSE 7860
CMD ["sh", "-c", "exec gunicorn --bind 0.0.0.0:7860 --workers 1 --threads 24 --timeout 600 --keep-alive 75 --access-logfile - app:app"]
