# Home Assistant add-on image. It builds MIRA from the GitHub release whose tag
# matches the add-on version (v<version>), so this folder only holds the add-on files.
FROM python:3.12-slim
ARG BUILD_VERSION
ENV PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends iputils-ping && rm -rf /var/lib/apt/lists/*
ADD https://github.com/jim1982ha/mira/archive/refs/tags/v${BUILD_VERSION}.tar.gz /tmp/mira.tar.gz
WORKDIR /app
RUN tar xzf /tmp/mira.tar.gz --strip-components=1 -C /app && rm /tmp/mira.tar.gz \
    && pip install --no-cache-dir -r requirements.txt
COPY run.py /run.py
CMD ["python", "/run.py"]
