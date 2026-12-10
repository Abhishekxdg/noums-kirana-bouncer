FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
COPY public ./public
COPY forkbase ./forkbase
COPY deploy/app/entrypoint.sh ./entrypoint.sh
RUN chmod +x ./entrypoint.sh

ENV PORT=8080
ENV SANDBOX_PORT=4100
ENV FORKBASE_MODEL=groq/openai/gpt-oss-120b
ENV FORKBASE_AGENT=support_agent
ENV FORKBASE_POLICY=support_agent

EXPOSE 8080
CMD ["./entrypoint.sh"]
