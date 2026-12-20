ARG BASE_IMAGE
FROM $BASE_IMAGE
COPY --chown=0:0 --chmod=0444 manifest.json /opt/wabp-deployment/account-delivery/manifest.json
ENV WABP_ACCOUNT_DEPLOYMENT_SHA256=2345df5c54b21e31318069743a31615f795f810bc8a763dbbe3ae07a47de1dfd
USER 62003:62003
RUN --network=none --mount=type=bind,target=/mnt,readonly --mount=type=tmpfs,target=/tmp node /mnt/verify.cjs
