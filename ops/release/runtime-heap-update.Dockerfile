# Apply only the reviewed production heap configuration to the exact previously
# compiled application image. Runtime sources and dependency closure are unchanged.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
COPY docker-compose.production.yml /app/docker-compose.production.yml
COPY ops/release/runtime-heap-update.Dockerfile /app/ops/release/runtime-heap-update.Dockerfile
ARG WABP_SOURCE_COMMIT
ARG WABP_SOURCE_TREE
LABEL org.opencontainers.image.revision=${WABP_SOURCE_COMMIT} \
      de.topomare.source.tree=${WABP_SOURCE_TREE}
USER topomare-wabp
