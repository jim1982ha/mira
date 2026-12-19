FROM python:3.12-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends iputils-ping && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY mira ./mira
ENV PYTHONUNBUFFERED=1
VOLUME ["/config", "/data"]
EXPOSE 8099
ENTRYPOINT ["python", "-m", "mira", "-c", "/config/config.yaml"]
CMD ["run"]
