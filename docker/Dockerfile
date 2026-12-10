# 跟 PVE 安裝的容器一樣是 Debian 13
FROM python:3.13-slim

# 中文楷體 TW-Kai、英數 Liberation Serif
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig fonts-cns11643-kai fonts-liberation \
 && fc-cache -f \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY pdfsign.py .
# 外掛全部裝上；不想要哪個就在 build 前刪掉，或掛一個自己的 plugins 目錄進來
COPY plugins/ ./plugins/

# 不用 root 跑；暫存目錄跟 install.sh 一樣放 /var/lib/pdfsign
RUN useradd --system --no-create-home pdfsign \
 && install -d -o pdfsign -g pdfsign /var/lib/pdfsign
USER pdfsign

ENV PDFSIGN_PORT=8080 \
    PDFSIGN_WORK_DIR=/var/lib/pdfsign \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/today', timeout=4)"

CMD ["python", "pdfsign.py"]
