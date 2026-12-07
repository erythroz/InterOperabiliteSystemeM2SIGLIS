// connecteur-partenaires :
// - reçoit les expéditions du fournisseur 2 (via la gateway) et les publie au format pivot ;
// - traduit chaque expédition vers le format de la boutique (Message Translator).
const express = require('express');
const fs = require('fs');
const path = require('path');
const { logger, connectBus, publish, subscribe } = require('./common');

const log = logger('CONNECTEUR');
const PORT = process.env.PORT || 3000;
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.join(__dirname, 'output');

// Format attendu par le logiciel de chaque boutique
const BOUTIQUES = { 'BOUTIQUE-A': 'json', 'BOUTIQUE-B': 'csv' };

function toBoutiqueA(msg) {
  return JSON.stringify({
    fournisseur: msg.supplier,
    numero_commande: msg.order_id,
    bon_livraison: msg.bl_number,
    date_expedition: msg.shipped_at,
    articles: msg.lines.map((l) => ({ code_ean: l.gtin, quantite: l.qty })),
  }, null, 2);
}

function toBoutiqueB(msg) {
  const header = 'fournisseur;commande;bon_livraison;date;ean;quantite';
  const rows = msg.lines.map((l) => [msg.supplier, msg.order_id, msg.bl_number, msg.shipped_at.substring(0, 10), l.gtin, l.qty].join(';'));
  return [header, ...rows].join('\n') + '\n';
}

(async () => {
  const channel = await connectBus(log);

  // ⑦ order.shipped (tous fournisseurs) -> fichier au format de la boutique
  await subscribe(channel, 'connecteur_queue', ['order.shipped'], async (msg) => {
    const format = BOUTIQUES[msg.boutique_id];
    if (!format) {
      log('MESSAGE-TRANSLATOR', `Boutique ${msg.boutique_id} sans connecteur, message ignoré`);
      return;
    }
    const dir = path.join(OUTPUT_DIR, msg.boutique_id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${msg.supplier}-commande-${msg.order_id}.${format}`);
    fs.writeFileSync(file, format === 'json' ? toBoutiqueA(msg) : toBoutiqueB(msg));
    log('MESSAGE-TRANSLATOR', `Expédition ${msg.supplier} n°${msg.order_id} traduite en ${format.toUpperCase()} pour ${msg.boutique_id} : ${path.relative(OUTPUT_DIR, file)}`);
  }, log);

  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // ⑥ Le fournisseur 2 envoie une expédition (rôle "fournisseur" vérifié par la gateway)
  app.post('/api/shipments', (req, res) => {
    const { order_id, boutique_id, bl_number, lines } = req.body || {};
    const valid = order_id && BOUTIQUES[boutique_id] && Array.isArray(lines) && lines.length > 0
      && lines.every((l) => /^\d{13}$/.test(String(l.gtin)) && Number(l.qty) > 0);
    if (!valid) {
      log('RECEPTION', `Expédition refusée : format invalide (${req.get('X-User') || '?'})`);
      return res.status(400).json({ error: 'Format invalide : order_id, boutique_id connu, lines [{gtin (13 chiffres), qty}]' });
    }
    const msg = publish(channel, 'order.shipped', {
      supplier: 'fournisseur-2',
      order_id,
      boutique_id,
      bl_number: bl_number || `F2-${order_id}`,
      lines: lines.map((l) => ({ gtin: String(l.gtin), qty: Number(l.qty) })),
      shipped_at: new Date().toISOString(),
    });
    log('RECEPTION', `Expédition du fournisseur 2 (commande ${order_id}) reçue et publiée au format pivot`);
    res.status(202).json({ accepted: true, message_id: msg.message_id });
  });

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
