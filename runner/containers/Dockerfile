# Use only the allowlisted context assembled by build.mjs.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,source=acton.tar.gz,target=/tmp/acton.tar.gz,readonly \
    echo 'c2e640eacbb5b6ece1c343cab2ab6d2db74643d0706777aad181ed7e6e1bfc16  /tmp/acton.tar.gz' | sha256sum -c - && \
    tar -xzf /tmp/acton.tar.gz -C /usr/local/bin ./acton && chmod 755 /usr/local/bin/acton
ENV NODE_ENV=production HOME=/tmp/runner
WORKDIR /app
COPY app/ ./
RUN chmod -R u=rwX,go=rX /app
# Acton script creates its build directory before the first RPC. Keep the
# scripts, libraries and project configuration read-only for the signer.
RUN install -d -m 0700 -o node -g node /app/contracts/v17.5/build
USER node
RUN acton --version | grep -q '^acton 1\.1\.0 ' && node --input-type=module -e 'await import("./backend/src/payout-daemon.mjs")'
ENTRYPOINT ["node","--disable-warning=ExperimentalWarning","runner/containers/entrypoint.mjs"]
