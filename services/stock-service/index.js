// stock-service (ERP Stocks) : seul maître du stock et des réservations.
const express = require('express');
const os = require('os');
const { EXCHANGE, logger, connectDb, connectBus, publish, subscribe } = require('./common');

const log = logger('STOCK');
const PORT = process.env.PORT || 3000;
const INSTANCE = process.env.INSTANCE_NAME || os.hostname();
const TTL = Number(process.env.RESERVATION_TTL_SECONDS || 60);

const DATE = "DATE_FORMAT(incoming_date, '%d/%m/%Y')";

(async () => {
  const db = await connectDb(log);
  const channel = await connectBus(log);

  // Expiration des réservations : cette file n'a pas de consommateur.
  // Au bout du TTL, RabbitMQ renvoie le message sur l'exchange avec la clé reservation.expired (dead-letter).
  await channel.assertQueue('reservation_ttl_queue', {
    durable: true,
    arguments: {
      'x-message-ttl': TTL * 1000,
      'x-dead-letter-exchange': EXCHANGE,
      'x-dead-letter-routing-key': 'reservation.expired',
    },
  });
  await channel.bindQueue('reservation_ttl_queue', EXCHANGE, 'reservation.created');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { res.set('X-Instance', INSTANCE); next(); });

  app.get('/health', (req, res) => res.json({ status: 'ok', instance: INSTANCE }));

  // Stock affiché aux boutiques : disponible = physique - réservé
  app.get('/api/stock', async (req, res) => {
    const [articles] = await db.query(
      `SELECT gtin, name, physical, reserved, physical - reserved AS available, incoming, ${DATE} AS incoming_date, alert_threshold
       FROM articles ORDER BY name`
    );
    log('LECTURE', `Stock consulté par ${req.get('X-User') || '?'} (instance ${INSTANCE})`);
    res.json({ instance: INSTANCE, articles });
  });

  // Réservation temporaire. Contrôle et réservation en UNE requête atomique :
  // deux boutiques ne peuvent pas réserver les mêmes articles.
  app.post('/api/stock/reservations', async (req, res) => {
    const boutique = req.get('X-Boutique-Id');
    const gtin = String(req.body.gtin || '');
    const qty = parseInt(req.body.qty, 10);
    if (!boutique || boutique === '-') return res.status(403).json({ error: 'Réservé aux boutiques' });
    if (!/^\d{13}$/.test(gtin) || !(qty > 0)) return res.status(400).json({ error: 'GTIN ou quantité invalide' });

    const [result] = await db.execute(
      'UPDATE articles SET reserved = reserved + ? WHERE gtin = ? AND physical - reserved >= ?',
      [qty, gtin, qty]
    );

    const [[article]] = await db.execute(
      `SELECT name, physical - reserved AS available, incoming, ${DATE} AS incoming_date, alert_threshold FROM articles WHERE gtin = ?`,
      [gtin]
    );
    if (!article) return res.status(404).json({ error: 'Article inconnu' });

    if (result.affectedRows === 0) {
      log('RESERVATION', `REFUSÉE : ${boutique} demande ${qty} x ${article.name}, disponible ${article.available} (instance ${INSTANCE})`);
      const later = article.incoming > 0 ? ` ${article.incoming} en production, arrivée prévue le ${article.incoming_date}.` : '';
      return res.status(409).json({
        error: 'Stock insuffisant',
        available: article.available,
        incoming: article.incoming,
        incoming_date: article.incoming_date,
        message: `Seulement ${article.available} disponible(s).${later}`,
      });
    }

    const [ins] = await db.execute(
      "INSERT INTO reservations (gtin, boutique_id, qty, status) VALUES (?, ?, ?, 'TEMPORARY')",
      [gtin, boutique, qty]
    );
    publish(channel, 'reservation.created', { reservation_id: ins.insertId, gtin, qty, boutique_id: boutique });
    log('RESERVATION', `ACCEPTÉE #${ins.insertId} : ${boutique} réserve ${qty} x ${article.name}, expire dans ${TTL}s (instance ${INSTANCE})`);

    if (article.available < article.alert_threshold) {
      publish(channel, 'stock.low', { gtin, name: article.name, available: article.available });
      log('ALERTE', `stock.low publié : ${article.name}, plus que ${article.available} disponible(s)`);
    }

    res.status(201).json({ reservation_id: ins.insertId, gtin, qty, status: 'TEMPORARY', expires_in_seconds: TTL });
  });

  // Réservations en cours d'une boutique
  app.get('/api/stock/reservations', async (req, res) => {
    const [rows] = await db.query(
      `SELECT r.id, r.gtin, a.name, r.qty, r.status,
              GREATEST(0, ? - TIMESTAMPDIFF(SECOND, r.created_at, NOW())) AS seconds_left
       FROM reservations r JOIN articles a ON a.gtin = r.gtin
       WHERE r.boutique_id = ? AND r.status = 'TEMPORARY' ORDER BY r.id DESC`,
      [TTL, req.get('X-Boutique-Id') || '']
    );
    res.json(rows);
  });

  // Route interne (non exposée par la gateway), appelée par order-service :
  // passe des réservations TEMPORARY en CONFIRMED, tout ou rien.
  app.post('/internal/reservations/confirm', async (req, res) => {
    const { boutique_id, reservation_ids } = req.body;
    if (!Array.isArray(reservation_ids) || reservation_ids.length === 0) {
      return res.status(400).json({ error: 'Aucune réservation à valider' });
    }
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT * FROM reservations WHERE id IN (?) FOR UPDATE', [reservation_ids]);
      const bad = reservation_ids.filter((id) => {
        const r = rows.find((x) => x.id === Number(id));
        return !r || r.boutique_id !== boutique_id || r.status !== 'TEMPORARY';
      });
      if (bad.length > 0) {
        await conn.rollback();
        log('VALIDATION', `REFUSÉE pour ${boutique_id} : réservation(s) ${bad.join(', ')} expirée(s) ou invalide(s)`);
        return res.status(409).json({ error: `Réservation(s) ${bad.join(', ')} expirée(s) ou invalide(s)` });
      }
      await conn.query("UPDATE reservations SET status = 'CONFIRMED' WHERE id IN (?)", [reservation_ids]);
      await conn.commit();
      log('VALIDATION', `Réservations ${reservation_ids.join(', ')} de ${boutique_id} : TEMPORARY -> CONFIRMED`);
      res.json({ lines: rows.map((r) => ({ reservation_id: r.id, gtin: r.gtin, qty: r.qty })) });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // order.shipped : sortie du stock physique et réservation soldée
  await subscribe(channel, 'stock_shipped_queue', ['order.shipped'], async (msg) => {
    if (msg.supplier !== 'surfwear') {
      log('MESSAGE-FILTER', `Expédition de "${msg.supplier}" ignorée (pas notre stock)`);
      return;
    }
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [seen] = await conn.execute('INSERT IGNORE INTO processed_messages (message_id) VALUES (?)', [msg.message_id]);
      if (seen.affectedRows === 0) {
        await conn.commit();
        log('IDEMPOTENCE', `Message ${msg.message_id} déjà traité, ignoré`);
        return;
      }
      for (const line of msg.lines) {
        const [[r]] = await conn.execute("SELECT * FROM reservations WHERE id = ? AND status = 'CONFIRMED' FOR UPDATE", [line.reservation_id]);
        if (!r) continue;
        await conn.execute('UPDATE articles SET physical = physical - ?, reserved = reserved - ? WHERE gtin = ?', [r.qty, r.qty, r.gtin]);
        await conn.execute("UPDATE reservations SET status = 'CONSUMED' WHERE id = ?", [r.id]);
      }
      await conn.commit();
      log('SORTIE-STOCK', `Commande ${msg.order_id} expédiée : stock physique mis à jour, réservations soldées`);
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }, log);

  // reservation.expired (dead-letter) : libère le stock si la commande n'a pas été validée
  await subscribe(channel, 'stock_expired_queue', ['reservation.expired'], async (msg) => {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [[r]] = await conn.execute('SELECT * FROM reservations WHERE id = ? FOR UPDATE', [msg.reservation_id]);
      if (r && r.status === 'TEMPORARY') {
        await conn.execute("UPDATE reservations SET status = 'EXPIRED' WHERE id = ?", [r.id]);
        await conn.execute('UPDATE articles SET reserved = reserved - ? WHERE gtin = ?', [r.qty, r.gtin]);
        log('EXPIRATION', `Réservation #${r.id} non validée : ${r.qty} x ${r.gtin} libéré(s)`);
      } else {
        log('EXPIRATION', `Réservation #${msg.reservation_id} déjà validée, rien à faire`);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }, log);

  app.listen(PORT, () => log('SERVEUR', `Instance ${INSTANCE} prête sur le port ${PORT}`));
})();
