# Default FileStore Docker image includes pg_dump and pg_restore.
# PostgreSQL client must be >= the database server major.
ARG POSTGRES_CLIENT_MAJOR=18
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public

FROM postgres:${POSTGRES_CLIENT_MAJOR}-bookworm
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
WORKDIR /app
COPY --from=build --chown=postgres:postgres /app /app
RUN mkdir -p /app/data && chown postgres:postgres /app/data
USER postgres
ENTRYPOINT []
EXPOSE 3000
CMD ["node","src/index.js"]
