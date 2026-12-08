// logistics-service : liste de préparation générée automatiquement, expédition et bon de livraison.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { logger, connectBus, publish, subscribe } = require('./common');

const log = logger('LOGISTIQUE');
const PORT = process.env.PORT || 3000;

// Liste de préparation, sauvegardée dans un fichier (volume Docker) pour survivre à un redémarrage
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'preparation.json');
const orders = new Map();
try {
  for (const o of JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))) orders.set(o.order_id, o);
} catch { /* premier démarrage : pas encore de fichier */ }
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify([...orders.values()]));
}

(async () => {
  const channel = await connectBus(log);
  if (orders.size) log('PREPARATION', `${orders.size} commande(s) rechargée(s) après redémarrage`);

  // ④ order.confirmed : la commande arrive dans la liste de préparation
  await subscribe(channel, 'logistics_queue', ['order.confirmed'], async (msg) => {
    if (orders.has(msg.order_id)) return;
    orders.set(msg.order_id, {
      order_id: msg.order_id,
      boutique_id: msg.boutique_id,
      lines: msg.lines,
      status: 'A_PREPARER',
      received_at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }),
    });
    save();
    log('PREPARATION', `Commande ${msg.order_id} de ${msg.boutique_id} ajoutée à la liste de préparation`);
  }, log);

  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.use('/logistics', express.static(path.join(__dirname, 'public')));

  app.get('/logistics/api/orders', (req, res) => {
    res.json([...orders.values()].sort((a, b) => b.order_id - a.order_id));
  });

  // ⑤ Expédition : génère le bon de livraison et publie order.shipped au format pivot
  app.post('/logistics/api/orders/:id/ship', (req, res) => {
    const order = orders.get(Number(req.params.id));
    if (!order) return res.status(404).json({ error: 'Commande inconnue' });
    if (order.status === 'EXPEDIEE') return res.status(409).json({ error: 'Déjà expédiée' });

    order.bl_number = `BL-${order.order_id}-${Date.now().toString().slice(-5)}`;
    order.status = 'EXPEDIEE';
    save();
    publish(channel, 'order.shipped', {
      supplier: 'surfwear',
      order_id: order.order_id,
      boutique_id: order.boutique_id,
      bl_number: order.bl_number,
      lines: order.lines,
      shipped_at: new Date().toISOString(),
    });
    log('EXPEDITION', `Commande ${order.order_id} expédiée (${order.bl_number}) : order.shipped publié par ${req.get('X-User') || '?'}`);
    res.json(order);
  });

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
