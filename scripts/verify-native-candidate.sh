#!/usr/bin/env bash
# GitHub-hosted candidate verification. The network has no route to WhatsApp.
set -euo pipefail
: "${GITHUB_RUN_ID:?A hosted candidate run is required}" "${GITHUB_RUN_ATTEMPT:?}"
image=${1:?Supply the immutable candidate reference}
[[ "$image" =~ @sha256:[a-f0-9]{64}$ ]]
network="wabp-native-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
created=()
docker network create --internal "$network" >/dev/null
cleanup() {
  for container in "${created[@]}"; do docker rm -fv "$container" >/dev/null || true; done
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
start() {
  local name=$1
  shift
  docker run -d --name "$network-$name" --network "$network" --network-alias "$name" "$@" >/dev/null
  created+=("$network-$name")
}
start pg --mount "type=bind,source=$PWD/prisma/migrations,target=/fixture-migrations,readonly" -e POSTGRES_USER=fixture -e POSTGRES_PASSWORD=fixture -e POSTGRES_DB=native_fixture \
  docker.io/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685
start redis docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2
# The image starts a temporary Unix-socket-only server while it creates the database.
# TCP becomes ready after the final server has taken over.
for i in {1..45}; do
  if docker exec "$network-pg" pg_isready -h 127.0.0.1 -U fixture -d native_fixture >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$network-pg" pg_isready -h 127.0.0.1 -U fixture -d native_fixture >/dev/null
common=(-e 'DATABASE_URL=postgresql://fixture:fixture@pg:5432/native_fixture?sslmode=disable' -e REDIS_URL=redis://redis:6379
  -e SECRET_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000
  -e WABS_DISABLED=true -e BOT_INTERNAL_ADMIN_TOKEN=isolated-native-runner-token -e WABP_NATIVE_FIXTURE_BINDINGS=native-candidate
  -e TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE= -e PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE=
  -e WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE= -e BOT_INTERNAL_ADMIN_TOKEN_FILE=)
# Each migration is one PostgreSQL query, including files that use temporary
# tables or a standalone CREATE INDEX CONCURRENTLY.
docker exec "$network-pg" sh -ec '
  for migration in /fixture-migrations/*/migration.sql; do
    psql -X -q -v ON_ERROR_STOP=1 -U fixture -d native_fixture -c "$(cat "$migration")" >/dev/null
  done
'
start console "${common[@]}" -e WABP_CONSOLE_AUTH_PROVIDER=local "$image" node dist/src/platform/operatorConsole/main.js
ready() {
  local service=$1 port=$2
  for i in {1..75}; do
    if docker exec "$network-$service" node -e "fetch('http://127.0.0.1:$port/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then return; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$network-$service") != true ]]; then break; fi
    sleep 1
  done
  docker logs --tail 8 "$network-$service" 2>&1 | sed -E 's/(setup code: ).*/\1[redacted]/; s/(postgresql|redis):\/\/[^ ]+/[redacted]/g'
  return 1
}
ready console 3100
setup=$(docker logs "$network-console" 2>&1 | sed -nE 's/.*setup code: ([A-Z0-9-]+).*/\1/p' | tail -1)
test -n "$setup"
docker exec -i -e NATIVE_FIXTURE_SETUP="$setup" "$network-console" node <<'JS'
const assert = require('node:assert/strict');
const {randomUUID}=require('node:crypto');
(async()=>{
  const base='http://127.0.0.1:3100';
  const signIn=await fetch(base+'/api/v1/auth/local/setup',{method:'POST',headers:{'content-type':'application/json',origin:base},
    body:JSON.stringify({username:'fixture-owner',password:randomUUID(),setupCode:process.env.NATIVE_FIXTURE_SETUP})});
  assert.ok(signIn.ok,'isolated console owner setup '+signIn.status);
  const cookie=signIn.headers.getSetCookie().map(row=>row.split(';')[0]).join('; ');
  async function get(path){const r=await fetch(base+path,{headers:{cookie}});assert.equal(r.status,200,path);return r.json();}
  const report=await get('/api/v1/providers/native-coverage');
  assert.equal(report.retained.providers.length,3); assert.ok(report.retained.ports['account.defaultTimer.read']);
  const {controls}=await get('/api/v1/whatsapp/native-capabilities?runtimeBindingId=native-candidate');
  assert.ok(controls.some(c=>c.id==='inline-form'&&c.enabled)); assert.ok(controls.some(c=>c.id==='send'&&c.route==='cloud'&&!c.enabled));
  console.log('Rebuilt console served the account controls and retained-provider inventory.');
})().catch(err=>{console.error(err.message);process.exitCode=1;});
JS
# Seed only this database. The bot runs outside any production namespace and has no linked credentials.
docker exec -i "$network-console" node <<'JS'
const { PrismaClient }=require('@prisma/client'); const db=new PrismaClient();
(async()=>{
  await db.whatsAppAccount.create({data:{id:'native-candidate-account',displayName:'Fixture',phoneNumber:'12025550178'}});
  await db.whatsAppSession.create({data:{id:'native-candidate-session',whatsAppAccountId:'native-candidate-account',localAuthPath:'data/wwebjs_auth/fixture'}});
  await db.runtimeBinding.create({data:{id:'native-candidate',whatsAppAccountId:'native-candidate-account',whatsAppSessionId:'native-candidate-session'}});
  // Seed the previous account's installed pack before starting the rebuilt runtime.
  const {I18nService} = require('./dist/src/platform/i18n/i18nService');
  const {MessageCatalogService} = require('./dist/src/platform/i18n/messageCatalogs');
  const account='native-candidate-account';
  await new I18nService({db,whatsAppAccountId:account}).installFromDirectory('/app/language-packs/pt-PT');
  const pack=await db.languagePackInstallation.findFirstOrThrow({where:{whatsAppAccountId:account,locale:'pt-PT'}});
  const previous=structuredClone(pack.sourceCatalogsJson);
  delete previous.core['flow.form.multiple'];
  const edited=structuredClone(previous);
  edited.core['flow.startHelp']='Ajuda da comunidade de teste.';
  await db.languagePackInstallation.update({where:{id:pack.id},data:{catalogsJson:edited,sourceCatalogsJson:previous}});
  await new MessageCatalogService(db,account).initialize('core',{
    en:{'core.flow.startHelp':'Old fixture start help.'},'pt-PT':{'core.flow.startHelp':edited.core['flow.startHelp']}
  });
  for (const number of ['12025550129','12025550178']) {
    const aliases = ['c.us','s.whatsapp.net'].map(domain => ({wid:number+'@'+domain,source:'candidate-fixture'}));
    await db.waIdentity.create({data:{wid:aliases[0].wid,aliases:{create:aliases}}});
  }
})().finally(()=>db.$disconnect());
JS
start companion --mount "type=bind,source=$PWD/tests/fixtures/native-candidate-companion.cjs,target=/native-fixture.cjs,readonly" "$image" node /native-fixture.cjs
for i in {1..20}; do
  docker exec "$network-companion" node -e "fetch('http://127.0.0.1:32145/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" && break
  sleep 1
done
start bot "${common[@]}" -e WA_WHATSMEOW_DAEMON_URL=http://companion:32145 -e WHATSAPP_ACCOUNT_ID=native-candidate-account -e WHATSAPP_SESSION_ID=native-candidate-session \
  -e RUNTIME_BINDING_ID=native-candidate "$image" node dist/src/runtime/accountRuntime/main.js
ready bot 3000
docker exec -i "$network-bot" node < tests/fixtures/native-flow-candidate.cjs
for pass in 1 2; do
  docker exec "$network-bot" ./node_modules/.bin/tsx scripts/replay-chat-archive.ts --chat 12025550129@c.us --limit 4 --json |
    jq -e 'if .chatCount == 1 and .totals.fetched == 1 and .totals.archived == 1 then true else error("Unexpected archive result " + tostring) end'
done
docker exec -i "$network-console" node <<'JS'
const assert = require('node:assert/strict');
const {PrismaClient}=require('@prisma/client');
const db=new PrismaClient();
(async()=>{
  const rows=await db.waMessageSearchDocument.findMany({where:{runtimeBindingId:'native-candidate',chatId:'12025550129@s.whatsapp.net'}});
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].nativeContentJson,{kind:'form-response',form:'form_message',parentId:'NATIVEFIXTUREPARENT',answers:{choice:'blue'}});
  console.log('The rebuilt account runtime replayed the form twice and retained one structured reply with the expected parent.');
})().finally(()=>db.$disconnect());
JS
