#!/usr/bin/env bash
# Scénario 2 : deux boutiques réservent EN MÊME TEMPS le même article.
# Il reste 10 pains de wax. A en veut 8, B en veut 6 : une seule peut passer.
cd "$(dirname "$0")" && source lib.sh
WAX=3760123450010
A=$(login boutique-a); B=$(login boutique-b)

titre "Stock de wax avant"
curl -s "$BASE/api/stock" -H "Authorization: Bearer $A" | grep -o "\"gtin\":\"$WAX\"[^}]*"

titre "Réservations simultanées : A demande 8, B demande 6"
curl -s -w '  -> HTTP %{http_code}\n' -X POST "$BASE/api/stock/reservations" -H "Authorization: Bearer $A" \
  -H 'Content-Type: application/json' -d "{\"gtin\":\"$WAX\",\"qty\":8}" | sed 's/^/Boutique A : /' &
curl -s -w '  -> HTTP %{http_code}\n' -X POST "$BASE/api/stock/reservations" -H "Authorization: Bearer $B" \
  -H 'Content-Type: application/json' -d "{\"gtin\":\"$WAX\",\"qty\":6}" | sed 's/^/Boutique B : /' &
wait

titre "Stock de wax après"
curl -s "$BASE/api/stock" -H "Authorization: Bearer $A" | grep -o "\"gtin\":\"$WAX\"[^}]*"
echo
