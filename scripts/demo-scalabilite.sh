#!/usr/bin/env bash
# Scénario 4a : plusieurs instances du stock-service derrière la même adresse.
# Avant : docker compose up -d --scale stock-service=3
cd "$(dirname "$0")" && source lib.sh
A=$(login boutique-a)
titre "6 appels à la même adresse $BASE/api/stock"
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -D - "$BASE/api/stock" -H "Authorization: Bearer $A" | grep -i '^x-instance' | sed "s/^/Appel $i -> /"
done
