#!/usr/bin/env bash
# Scénario 4b : la gateway refuse les accès non autorisés avant d'atteindre les services.
cd "$(dirname "$0")" && source lib.sh
A=$(login boutique-a)
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

titre "Contrôle des droits par la gateway"
echo "Sans jeton, GET /api/stock                         -> $(code "$BASE/api/stock")  (attendu 401)"
echo "Boutique A, GET /api/stock                         -> $(code "$BASE/api/stock" -H "Authorization: Bearer $A")  (attendu 200)"
echo "Boutique A, GET /api/orders?boutique=BOUTIQUE-A    -> $(code "$BASE/api/orders?boutique=BOUTIQUE-A" -H "Authorization: Bearer $A")  (attendu 200)"
echo "Boutique A, GET /api/orders?boutique=BOUTIQUE-B    -> $(code "$BASE/api/orders?boutique=BOUTIQUE-B" -H "Authorization: Bearer $A")  (attendu 403)"
echo "Boutique A, GET /logistics/api/orders              -> $(code "$BASE/logistics/api/orders" -H "Authorization: Bearer $A")  (attendu 403)"
echo "Boutique A, POST /api/shipments                    -> $(code -X POST "$BASE/api/shipments" -H "Authorization: Bearer $A")  (attendu 403)"
echo "Jeton falsifié, GET /api/stock                     -> $(code "$BASE/api/stock" -H "Authorization: Bearer abc.def.ghi")  (attendu 401)"
