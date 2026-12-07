// order-service (ERP Ventes) : la commande existe enfin dans le SI.
const express = require('express');
const { logger, connectDb, connectBus, publish, subscribe } = require('./common');

const log = logger('ORDER');
const PORT = process.env.PORT || 3000;
const STOCK_URL = process.env.STOCK_URL || 'http://stock-service:3000';

(async () => {
  const db = await connectDb(log);
  const channel = await connectBus(log);

  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // ③ Validation : confirme les réservations auprès du stock (REST), enregistre la commande,
  // puis publie order.confirmed (asynchrone) pour la logistique.
  app.post('/api/orders', async (req, res) => {
    const boutique = req.get('X-Boutique-Id');
    const ids = (req.body.reservation_ids || []).map(Number);

    const r = await fetch(`${STOCK_URL}/internal/reservations/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ boutique_id: boutique, reservation_ids: ids }),
    });
    const body = await r.json();
    if (!r.ok) {
      log('COMMANDE', `REFUSÉE pour ${boutique} : ${body.error}`);
      return res.status(r.status).json(body);
    }

    const conn = await db.getConnection();
    let orderId;
    try {
      await conn.beginTransaction();
      const [ins] = await conn.execute('INSERT INTO orders (boutique_id) VALUES (?)', [boutique]);
      orderId = ins.insertId;
      for (const l of body.lines) {
        await conn.execute('INSERT INTO order_lines (order_id, gtin, qty, reservation_id) VALUES (?, ?, ?, ?)', [orderId, l.gtin, l.qty, l.reservation_id]);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    publish(channel, 'order.confirmed', { order_id: orderId, boutique_id: boutique, lines: body.lines });
    log('COMMANDE', `Commande ${orderId} de ${boutique} enregistrée (${body.lines.length} ligne(s)) : order.confirmed publié`);
    res.status(201).json({ order_id: orderId, status: 'CONFIRMED', lines: body.lines });
  });

  // Commandes d'une boutique (la gateway a déjà vérifié qu'elle ne lit que les siennes).
  // Le commercial voit toutes les boutiques, sauf s'il en demande une.
  app.get('/api/orders', async (req, res) => {
    const boutique = req.query.boutique || req.get('X-Boutique-Id');
    const all = req.get('X-User-Role') === 'commercial' && !req.query.boutique;
    const [orders] = await db.execute(
      `SELECT id, boutique_id, status, bl_number, DATE_FORMAT(created_at, '%d/%m %H:%i') AS created_at FROM orders
       ${all ? '' : 'WHERE boutique_id = ?'} ORDER BY id DESC`,
      all ? [] : [boutique || '']
    );
    for (const o of orders) {
      const [lines] = await db.execute('SELECT gtin, qty FROM order_lines WHERE order_id = ?', [o.id]);
      o.lines = lines;
    }
    res.json(orders);
  });

  // order.shipped : mise à jour du statut de la commande
  await subscribe(channel, 'order_shipped_queue', ['order.shipped'], async (msg) => {
    if (msg.supplier !== 'surfwear') {
      log('MESSAGE-FILTER', `Expédition de "${msg.supplier}" ignorée (pas notre commande)`);
      return;
    }
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [seen] = await conn.execute('INSERT IGNORE INTO processed_messages (message_id) VALUES (?)', [msg.message_id]);
      if (seen.affectedRows > 0) {
        await conn.execute("UPDATE orders SET status = 'SHIPPED', bl_number = ?, shipped_at = NOW() WHERE id = ?", [msg.bl_number, msg.order_id]);
        log('STATUT', `Commande ${msg.order_id} : CONFIRMED -> SHIPPED (${msg.bl_number})`);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }, log);

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
