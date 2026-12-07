#!/usr/bin/env bash
# Scénario 5 : le fournisseur 2 envoie une expédition via la gateway, au format pivot.
# Le connecteur la traduit pour la boutique (JSON pour A, CSV pour B).
cd "$(dirname "$0")" && source lib.sh
BOUTIQUE=${1:-BOUTIQUE-B}
F2=$(login fournisseur2)
titre "Fournisseur 2 -> $BOUTIQUE"
curl -s -w '  -> HTTP %{http_code}\n' -X POST "$BASE/api/shipments" -H "Authorization: Bearer $F2" -H 'Content-Type: application/json' \
  -d "{\"order_id\":\"F2-$RANDOM\",\"boutique_id\":\"$BOUTIQUE\",\"lines\":[{\"gtin\":\"4006381333931\",\"qty\":12},{\"gtin\":\"5901234123457\",\"qty\":4}]}"
echo "Fichier produit dans output/$BOUTIQUE/ :"
sleep 1; ls -t "${OUTPUT:-../output}/$BOUTIQUE/" 2>/dev/null | head -1
