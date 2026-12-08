// portail-b2b : interface web des responsables de boutique + alertes de stock.
const express = require('express');
const path = require('path');
const { logger, connectBus, subscribe } = require('./common');

const log = logger('PORTAIL');
const PORT = process.env.PORT || 3000;
const alerts = [];

(async () => {
  const channel = await connectBus(log);

  // ⑧ stock.low : alerte affichée sur le portail
  await subscribe(channel, 'portail_alerts_queue', ['stock.low'], async (msg) => {
    alerts.unshift({ ...msg, at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }) });
    alerts.splice(20);
    log('ALERTE', `Stock bas : ${msg.name} (${msg.available} disponible(s))`);
  }, log);

  const app = express();
  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/alerts', (req, res) => res.json(alerts));
  app.use(express.static(path.join(__dirname, 'public')));

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
