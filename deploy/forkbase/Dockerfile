FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl openssl \
  && rm -rf /var/lib/apt/lists/*

# Install official Forkbase + Chronos engine release binaries (no Rust compilation)
ENV PATH="/root/.local/bin:${PATH}"
RUN curl -fsSL https://forkbase.tech/install.sh | sh -s -- --engine --yes --no-setup \
  && forkbase --version

WORKDIR /srv/forkbase
COPY entrypoint.sh /srv/forkbase/entrypoint.sh
RUN chmod +x /srv/forkbase/entrypoint.sh

ENV PORT=8080
ENV FORKBASE_DB=chronos
EXPOSE 8080

CMD ["/srv/forkbase/entrypoint.sh"]
