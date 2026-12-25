ARG BASE_IMAGE
FROM $BASE_IMAGE
COPY --chown=0:0 --chmod=0444 manifest.json /opt/wabp-deployment/account-delivery/manifest.json
ENV WABP_ACCOUNT_DEPLOYMENT_SHA256=0bd6c1608917d4b3821352b3f8eb5a0c464246966034bc637e46477c4691a4e5
USER 62003:62003
RUN --network=none --mount=type=bind,target=/mnt,readonly --mount=type=tmpfs,target=/tmp node /mnt/verify.cjs
