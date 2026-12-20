ARG BASE_IMAGE
FROM $BASE_IMAGE
COPY --chown=0:0 --chmod=0444 manifest.json /opt/wabp-deployment/account-delivery/manifest.json
ENV WABP_ACCOUNT_DEPLOYMENT_SHA256=e2adbca32961aaeb841952ac0433f95298d77c4d26a3775bf96a42978d4328d6
USER 62003:62003
RUN --network=none --mount=type=bind,target=/mnt,readonly --mount=type=tmpfs,target=/tmp node /mnt/verify.cjs
