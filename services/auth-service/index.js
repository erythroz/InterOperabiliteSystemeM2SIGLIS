// auth-service : connexion (émission du JWT) et contrôle des droits pour la gateway Traefik.
const express = require('express');
const jwt = require('jsonwebtoken');
const { logger, connectDb } = require('./common');

const log = logger('AUTH');
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'secret-de-demo-a-changer';

// Droits par chemin : quels rôles peuvent appeler quelle route
const RULES = [
  { prefix: '/api/stock', roles: ['boutique', 'logisticien'] },
  { prefix: '/api/orders', roles: ['boutique'] },
  { prefix: '/api/alerts', roles: ['boutique'] },
  { prefix: '/api/shipments', roles: ['fournisseur'] },
  { prefix: '/logistics', roles: ['logisticien'] },
];

function readToken(req) {
  const auth = req.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const cookie = (req.get('Cookie') || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('token='));
  return cookie ? cookie.slice(6) : null;
}

(async () => {
  const db = await connectDb(log);
  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // Ⓐ Connexion : vérifie le compte et renvoie un JWT qui contient le rôle
  app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    const [rows] = await db.execute(
      'SELECT username, role, boutique_id FROM users WHERE username = ? AND password_hash = SHA2(?, 256)',
      [username || '', password || '']
    );
    if (rows.length === 0) {
      log('CONNEXION', `Échec pour "${username}"`);
      return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect' });
    }
    const user = rows[0];
    const token = jwt.sign({ sub: user.username, role: user.role, boutique_id: user.boutique_id }, SECRET, { expiresIn: '8h' });
    log('CONNEXION', `${user.username} connecté (rôle ${user.role}) : JWT émis`);
    res.set('Set-Cookie', `token=${token}; Path=/; SameSite=Lax`);
    res.json({ token, username: user.username, role: user.role, boutique_id: user.boutique_id });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.set('Set-Cookie', 'token=; Path=/; Max-Age=0');
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    try {
      const u = jwt.verify(readToken(req) || '', SECRET);
      res.json({ username: u.sub, role: u.role, boutique_id: u.boutique_id });
    } catch {
      res.status(401).json({ error: 'Non connecté' });
    }
  });

  // Ⓑ Contrôle de chaque requête (appelé par Traefik, mécanisme forwardAuth)
  app.get('/verify', (req, res) => {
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
      user = jwt.verify(token, SECRET);
    } catch {
      log('CONTROLE', `401 ${method} ${uri} : jeton invalide ou expiré`);
      if (isPage) return res.redirect(302, loginUrl);
      return res.status(401).json({ error: 'Jeton invalide ou expiré' });
    }

    const rule = RULES.find((r) => uri.startsWith(r.prefix));
    if (!rule || !rule.roles.includes(user.role)) {
      log('CONTROLE', `403 ${method} ${uri} : rôle "${user.role}" non autorisé`);
      return res.status(403).json({ error: `Accès refusé pour le rôle ${user.role}` });
    }

    // Une boutique ne peut lire que ses propres commandes
    const asked = new URL(uri, 'http://x').searchParams.get('boutique');
    if (rule.prefix === '/api/orders' && asked && asked !== user.boutique_id) {
      log('CONTROLE', `403 ${method} ${uri} : ${user.boutique_id} demande les commandes de ${asked}`);
      return res.status(403).json({ error: 'Vous ne pouvez consulter que les commandes de votre boutique' });
    }

    log('CONTROLE', `200 ${method} ${uri} : ${user.sub} (${user.role})`);
    res.set('X-User', user.sub);
    res.set('X-User-Role', user.role);
    res.set('X-Boutique-Id', user.boutique_id || '-');
    res.sendStatus(200);
  });

  app.listen(PORT, () => log('SERVEUR', `Prêt sur le port ${PORT}`));
})();
