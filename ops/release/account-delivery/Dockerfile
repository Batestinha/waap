ARG BASE_IMAGE
FROM $BASE_IMAGE
COPY --chown=0:0 --chmod=0444 manifest.json /opt/wabp-deployment/account-delivery/manifest.json
ENV WABP_ACCOUNT_DEPLOYMENT_SHA256=537ffb38bf46d910820bd5229157f8c06f25954c39f672be9503f2750d503f4a
USER 62003:62003
RUN --network=none --mount=type=bind,target=/mnt,readonly --mount=type=tmpfs,target=/tmp node /mnt/verify.cjs
