// Code partagé par tous les services : logs, connexion MySQL, connexion RabbitMQ.
// amqplib et mysql2 sont chargés seulement par les services qui en ont besoin.
const crypto = require('crypto');

const EXCHANGE = 'event_bus';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }); // AAAA-MM-JJ HH:MM:SS, heure de Paris

// Format de log commun : [date] [SERVICE] [ACTION] message
function logger(service) {
  return (tag, msg) => console.log(`[${now()}] [${service}] [${tag}] ${msg}`);
}

// Connexion à MySQL avec nouvelle tentative (MySQL peut démarrer après le service)
async function connectDb(log) {
  const mysql = require('mysql2/promise');
  while (true) {
    try {
      const pool = mysql.createPool({
        host: process.env.DB_HOST || 'mysql',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        connectionLimit: 10,
        // MySQL 8.4 (caching_sha2_password) sans TLS : la clé publique du serveur est demandée.
        // Acceptable sur le réseau Docker interne ; en production on activerait TLS.
        allowPublicKeyRetrieval: true,
      });
      await pool.query('SELECT 1');
      log('MYSQL', `Connecté au schéma "${process.env.DB_NAME}"`);
      return pool;
    } catch (err) {
      log('MYSQL', `En attente de MySQL (${err.code || err.message})...`);
      await sleep(3000);
    }
  }
}

// Connexion à RabbitMQ avec nouvelle tentative
async function connectBus(log) {
  const amqp = require('amqplib');
  while (true) {
    try {
      const conn = await amqp.connect(process.env.RABBITMQ_URL || 'amqp://rabbitmq');
      conn.on('close', () => {
        log('RABBITMQ', 'Connexion perdue, arrêt du service (Docker le relance)');
        process.exit(1);
      });
      const channel = await conn.createChannel();
      await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
      await channel.prefetch(1);
      log('RABBITMQ', 'Connecté au broker');
      return channel;
    } catch (err) {
      log('RABBITMQ', 'En attente de RabbitMQ...');
      await sleep(3000);
    }
  }
}

// Publie un événement persistant sur l'exchange. Chaque message a un identifiant unique.
function publish(channel, routingKey, msg) {
  const body = { message_id: crypto.randomUUID(), ...msg };
  channel.publish(EXCHANGE, routingKey, Buffer.from(JSON.stringify(body)), {
    persistent: true,
    contentType: 'application/json',
  });
  return body;
}

// Abonne une file durable à une ou plusieurs clés (publish-subscribe).
// Le message n'est acquitté qu'après un traitement réussi.
async function subscribe(channel, queue, routingKeys, handler, log) {
  await channel.assertQueue(queue, { durable: true });
  for (const key of routingKeys) await channel.bindQueue(queue, EXCHANGE, key);
  await channel.consume(queue, async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.content.toString());
    } catch {
      log('ERREUR', 'Message illisible, ignoré');
      return channel.ack(raw);
    }
    try {
      await handler(msg, raw.fields.routingKey);
      channel.ack(raw);
    } catch (err) {
      log('ERREUR', `${err.message} : message remis en file`);
      await sleep(2000);
      channel.nack(raw, false, true);
    }
  });
}

module.exports = { EXCHANGE, sleep, logger, connectDb, connectBus, publish, subscribe };
