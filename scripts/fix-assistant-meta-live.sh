#!/usr/bin/env bash
# Zet Meta-koppeling op productie (Class-Models-pagina + eerste EUR-advertentieaccount).
set -euo pipefail
API_URL="${API_URL:-https://api.class-models.be}"
META_ENV="${META_ENV:-$HOME/Desktop/Meta sleutels Facebook/meta-sleutels.env}"

if [[ $# -lt 2 ]]; then
  echo "Gebruik: $0 <admin-login> <wachtwoord>"
  echo "Optioneel: API_URL=… META_ENV=/pad/naar/meta-sleutels.env"
  exit 1
fi
IDENT="$1"
PASS="$2"

if [[ ! -f "$META_ENV" ]]; then
  echo "Meta-env niet gevonden: $META_ENV"
  exit 1
fi
# shellcheck disable=SC1090
set -a && source "$META_ENV" && set +a
if [[ -z "${META_USER_ACCESS_TOKEN:-}" ]]; then
  echo "META_USER_ACCESS_TOKEN ontbreekt in $META_ENV"
  exit 1
fi

echo "Inloggen op $API_URL …"
LOGIN_JSON=$(curl -sS -X POST "$API_URL/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"identifier\":\"$IDENT\",\"password\":\"$PASS\"}")

TOKEN=$(node -e "const j=JSON.parse(process.argv[1]); process.stdout.write(j.access_token||'');" "$LOGIN_JSON")
if [[ -z "$TOKEN" ]]; then
  echo "Inloggen mislukt:"
  echo "$LOGIN_JSON"
  exit 1
fi

auth=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')

echo "Meta-sleutel doorgeven …"
CHOICE_JSON=$(curl -sS -X POST "$API_URL/admin/assistant/meta/token" "${auth[@]}" \
  -d "$(node -e "process.stdout.write(JSON.stringify({token:process.env.T}));" T="$META_USER_ACCESS_TOKEN")")

PAGE_ID=$(node -e "
const j=JSON.parse(process.argv[1]);
const pages=j.pages||[];
const cm=pages.find(p=>/class-?models/i.test(p.name||''))||pages.find(p=>p.id==='1412311701975857')||pages[0];
const ad=(j.adAccounts||[]).find(a=>a.currency==='EUR')||(j.adAccounts||[])[0];
if(!cm) process.exit(2);
process.stdout.write(JSON.stringify({pageId:cm.id,adAccountId:ad&&ad.id}));
" "$CHOICE_JSON")

echo "Koppelen: $PAGE_ID"
curl -sS -X POST "$API_URL/admin/assistant/meta/choose" "${auth[@]}" -d "$PAGE_ID"
echo
echo "Status:"
curl -sS "$API_URL/admin/assistant" -H "Authorization: Bearer $TOKEN" | node -pe "const j=JSON.parse(require('fs').readFileSync(0,'utf8')); j.social"