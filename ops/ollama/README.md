# Private WABP inference

Deploy the Compose file under `/etc/topomare/wabp/ollama` and install the systemd
unit. Set the digest-pinned `OLLAMA_IMAGE` and an existing 62003-owned
`OLLAMA_MODEL_DIR` in `/etc/topomare/wabp/ollama.env`. Pull the image and provision
the selected model in a measured, admitted maintenance window. The running
service publishes no host ports. WABP reaches it over its private Docker
network at `http://wabp-ollama:11434/api/chat`.

Keep provider selection, scoped eligibility, account budgets and credentials in
Assistant accounts. PalhacoteCore continues using its deterministic path until
an operator enables semantic learning and selects an eligible local account.
