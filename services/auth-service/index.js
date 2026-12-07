// auth-service : façade entre la gateway Traefik et Keycloak.
// - /api/auth/login : échange identifiant + mot de passe contre un jeton Keycloak (OIDC)
// - /verify : appelé par Traefik (forwardAuth) pour chaque requête protégée ; vérifie la
//   signature du jeton avec les clés publiques de Keycloak (JWKS) puis les droits par chemin.
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { logger, sleep } = require('./common');

const log = logger('AUTH');
const PORT = process.env.PORT || 3000;
const KEYCLOAK_URL = process.env.KEYCLOAK_URL || 'http://keycloak:8080';
const REALM = process.env.KEYCLOAK_REALM || 'surfwear';
const CLIENT_ID = process.env.KEYCLOAK_CLIENT_ID || 'surfwear-gateway';
const ISSUER = `${KEYCLOAK_URL}/realms/${REALM}`;
const OIDC = `${ISSUER}/protocol/openid-connect`;

const ROLES = ['boutique', 'commercial', 'logisticien', 'fournisseur'];

// Droits par chemin : quels rôles peuvent appeler quelle route (et avec quelles méthodes)
const RULES = [
  { prefix: '/api/stock', roles: ['boutique', 'logisticien'] },
  { prefix: '/api/stock', roles: ['commercial'], methods: ['GET'] },
  { prefix: '/api/orders', roles: ['boutique'] },
  { prefix: '/api/orders', roles: ['commercial'], methods: ['GET'] },
  { prefix: '/api/alerts', roles: ['boutique', 'commercial'] },
  { prefix: '/api/shipments', roles: ['fournisseur'] },
  { prefix: '/logistics', roles: ['logisticien'] },
];

// --- Clés publiques de Keycloak (JWKS), mises en cache par identifiant de clé ---
const keys = new Map();
async function publicKey(kid) {
  if (!keys.has(kid)) {
    const { keys: jwks } = await fetch(`${OIDC}/certs`).then((r) => r.json());
    for (const k of jwks) if (k.use === 'sig') keys.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
  }
  return keys.get(kid);
}

// Vérifie le jeton (signature RS256, émetteur, expiration) et renvoie l'utilisateur
async function verifyToken(token) {
  const decoded = jwt.decode(token, { complete: true });
  const key = decoded && (await publicKey(decoded.header.kid));
  if (!key) throw new Error('clé inconnue');
  const p = jwt.verify(token, key, { algorithms: ['RS256'], issuer: ISSUER });
  const realmRoles = (p.realm_access && p.realm_access.roles) || [];
  return {
    username: p.preferred_username,
    name: [p.given_name, p.family_name].filter(Boolean).join(' '),
    role: ROLES.find((r) => realmRoles.includes(r)) || null,
    // La boutique est le groupe Keycloak de l'utilisateur
    boutique_id: (p.groups || []).find((g) => g.startsWith('BOUTIQUE-')) || null,
  };
}

function readToken(req) {
  const auth = req.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const cookie = (req.get('Cookie') || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('token='));
  return cookie ? cookie.slice(6) : null;
}

(async () => {
  // Attend que Keycloak publie ses clés (il démarre plus lentement que les autres conteneurs)
  while (true) {
    try { await publicKey('-'); log('KEYCLOAK', `Clés publiques du realm "${REALM}" chargées`); break; }
    catch { log('KEYCLOAK', 'En attente de Keycloak...'); await sleep(3000); }
  }

  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // Ⓐ Connexion : Keycloak vérifie le compte et émet le jeton (grant "password" OIDC)
  app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    const kc = await fetch(`${OIDC}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: CLIENT_ID, scope: 'openid', username: username || '', password: password || '' }),
    });
    const body = await kc.json();
    if (!kc.ok) {
      log('CONNEXION', `Échec pour "${username}" (Keycloak : ${body.error_description || body.error})`);
      return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect' });
    }
    const user = await verifyToken(body.access_token);
    log('CONNEXION', `${user.username} connecté via Keycloak (rôle ${user.role}${user.boutique_id ? ', ' + user.boutique_id : ''})`);
    res.set('Set-Cookie', `token=${body.access_token}; Path=/; SameSite=Lax; HttpOnly`);
    res.json({ token: body.access_token, ...user });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.set('Set-Cookie', 'token=; Path=/; Max-Age=0');
    res.json({ ok: true });
  });

  app.get('/api/auth/me', async (req, res) => {
    try {
      res.json(await verifyToken(readToken(req) || ''));
    } catch {
      res.status(401).json({ error: 'Non connecté' });
    }
  });

  // Ⓑ Contrôle de chaque requête (appelé par Traefik, mécanisme forwardAuth)
  app.get('/verify', async (req, res) => {
    const uri = req.get('X-Forwarded-Uri') || '/';
    const method = req.get('X-Forwarded-Method') || 'GET';
    const isPage = uri.startsWith('/logistics') && !uri.startsWith('/logistics/api');
    const token = readToken(req);
    // Adresse publique de la page de connexion (vue depuis le navigateur, via la gateway)
    const loginUrl = `${req.get('X-Forwarded-Proto') || 'http'}://${req.get('X-Forwarded-Host') || 'localhost:8080'}/`;

    if (!token) {
      log('CONTROLE', `401 ${method} ${uri} : aucun jeton`);
      if (isPage) return res.redirect(302, loginUrl);
      return res.status(401).json({ error: 'Authentification requise' });
    }

    let user;
    try {
      user = await verifyToken(token);
    } catch {
      log('CONTROLE', `401 ${method} ${uri} : jeton invalide ou expiré`);
      if (isPage) return res.redirect(302, loginUrl);
      return res.status(401).json({ error: 'Jeton invalide ou expiré' });
    }

    const allowed = RULES.some((r) => uri.startsWith(r.prefix) && r.roles.includes(user.role) && (!r.methods || r.methods.includes(method)));
    if (!allowed) {
      log('CONTROLE', `403 ${method} ${uri} : rôle "${user.role}" non autorisé`);
      return res.status(403).json({ error: `Accès refusé pour le rôle ${user.role}` });
    }

    // Une boutique ne peut lire que ses propres commandes
    const asked = new URL(uri, 'http://x').searchParams.get('boutique');
    if (user.role === 'boutique' && uri.startsWith('/api/orders') && asked && asked !== user.boutique_id) {
      log('CONTROLE', `403 ${method} ${uri} : ${user.boutique_id} demande les commandes de ${asked}`);
      return res.status(403).json({ error: 'Vous ne pouvez consulter que les commandes de votre boutique' });
    }

    log('CONTROLE', `200 ${method} ${uri} : ${user.username} (${user.role})`);
    res.set('X-User', user.username);
    res.set('X-User-Role', user.role);
    res.set('X-Boutique-Id', user.boutique_id || '-');
    res.sendStatus(200);
  });

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
