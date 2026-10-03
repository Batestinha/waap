# Reuse the reviewed runtime and transport binaries. This release changes only
# TypeScript and the neutral Workspace protocol; the dependency lock must match.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
COPY package-lock.json /tmp/candidate-package-lock.json
RUN cmp /app/package-lock.json /tmp/candidate-package-lock.json && rm /tmp/candidate-package-lock.json
COPY packages/workspace-connector-contracts /app/packages/workspace-connector-contracts
COPY src/platform/integrations/topomareRegistrationLink/service.ts /app/src/platform/integrations/topomareRegistrationLink/service.ts
COPY src/platform/governance/authz/freshScopeMembership.ts /app/src/platform/governance/authz/freshScopeMembership.ts
COPY src/runtime/accountRuntime/main.ts src/runtime/accountRuntime/httpServer.ts /app/src/runtime/accountRuntime/
COPY src/adminBot/flows/flowEngine.ts src/adminBot/flows/flowPromptManager.ts /app/src/adminBot/flows/
RUN npm --prefix packages/workspace-connector-contracts run build \
    && NODE_OPTIONS=--max-old-space-size=1536 ./node_modules/.bin/tsc -p tsconfig.build.json
USER topomare-wabp
