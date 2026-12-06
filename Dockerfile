# Образ для Render: Node.js + Python (ezdxf, matplotlib) + LibreDWG для чтения DWG/DXF
FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# DWG -> DXF. Если пакета нет в репозитории, сборка не падает: тогда DXF работает, а DWG отключается.
RUN apt-get update \
 && (apt-get install -y --no-install-recommends libredwg-tools || echo "libredwg-tools недоступен: DWG будет отключён") \
 && rm -rf /var/lib/apt/lists/*

# DXF -> изображения
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir "ezdxf>=1.3,<2" matplotlib

WORKDIR /app
COPY . .

ENV NODE_ENV=production \
    PYTHON_BIN=/opt/venv/bin/python3 \
    MPLBACKEND=Agg \
    MPLCONFIGDIR=/tmp/mpl

EXPOSE 3000
CMD ["node", "server.js"]
