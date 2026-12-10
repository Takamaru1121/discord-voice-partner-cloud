FROM python:3.11-slim

WORKDIR /app

# Discord音声処理（Opusエンコード・暗号化）に必要な最小パッケージをインストール
RUN apt-get update && apt-get install -y --no-install-recommends \
    libopus0 \
    libffi-dev \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY bot.py .

# コンテナ落ちても自動復旧しやすいようバッファリングを無効化
ENV PYTHONUNBUFFERED=1

CMD ["python", "bot.py"]
