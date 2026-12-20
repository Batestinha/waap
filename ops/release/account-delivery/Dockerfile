ARG BASE_IMAGE
FROM $BASE_IMAGE
COPY --chown=0:0 --chmod=0444 manifest.json /opt/wabp-deployment/account-delivery/manifest.json
ENV WABP_ACCOUNT_DEPLOYMENT_SHA256=6eec547f1d3a40e1e8b2e8eb1a72755a6e2f97e8213b71f724d355e9eb1b9810
USER 62003:62003
RUN --network=none --mount=type=bind,target=/mnt,readonly --mount=type=tmpfs,target=/tmp node /mnt/verify.cjs
