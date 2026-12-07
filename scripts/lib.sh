# Fonctions communes aux scripts de démo
BASE=${BASE:-http://localhost:8080}

# login <utilisateur> : affiche le jeton JWT
login() {
  curl -s -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$1\",\"password\":\"surf\"}" | sed -E 's/.*"token":"([^"]+)".*/\1/'
}

titre() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
