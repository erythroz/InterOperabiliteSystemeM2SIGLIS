// Fonctions communes aux écrans (boutique, logisticien, fournisseur 2)
const $ = (id) => document.getElementById(id);

// Appel d'API via la gateway (le jeton est dans le cookie)
async function api(url, options = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...options });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body, instance: res.headers.get('X-Instance') };
}

const errorText = (r) => r.body.message || r.body.error || `service indisponible (HTTP ${r.status})`;

function toast(text, ok) {
  let t = $('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = text;
  t.className = ok ? 'ok' : 'ko';
  clearTimeout(t.timer);
  t.timer = setTimeout(() => t.classList.add('hidden'), 6000);
}

// Page d'accueil de chaque rôle
const HOME = { boutique: '/', commercial: '/commercial.html', logisticien: '/logistics/', fournisseur: '/fournisseur.html' };

// Vérifie la session, renvoie l'utilisateur ou redirige vers la bonne page
async function session(role) {
  const r = await api('/api/auth/me');
  if (!r.ok) { if (location.pathname !== '/') location.href = '/'; return null; }
  if (r.body.role !== role) { location.href = HOME[r.body.role] || '/'; return null; }
  $('who-name').textContent = [r.body.name || r.body.username, r.body.boutique_id].filter(Boolean).join(' · ');
  $('logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.href = '/'; };
  return r.body;
}

// Noms des articles (GTIN -> libellé), lus dans le stock
const names = {};
async function loadNames() {
  const r = await api('/api/stock');
  if (r.ok) r.body.articles.forEach((a) => { names[a.gtin] = a.name; });
  return r;
}
const lineText = (lines) => lines.map((l) => `${l.qty} × ${names[l.gtin] || l.gtin}`).join('<br>');
