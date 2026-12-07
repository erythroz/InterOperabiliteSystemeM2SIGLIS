# Surfwear Interop

Prototype de la solution d'interopérabilité entre l'entreprise de surfwear, ses boutiques clientes et un second fournisseur (question 7 du projet fil rouge).

Master 2 SIGLIS, Université de Pau et des Pays de l'Adour, UE Interopérabilité des systèmes d'information (E. Begon, C. Merlo), 2026-2027.
Groupe : DESPRAIRIES Antoine, CANTERO Unai, EL MAJIDI Ayman.

## Le problème en deux lignes

Aujourd'hui le stock n'est retiré de l'ERP qu'au moment du colis : entre la confirmation du lundi et la préparation du mercredi, le même article peut être promis à plusieurs boutiques. Les commandes passent par téléphone et mail, puis sont ressaisies à la main.

Le prototype montre la solution de notre étude technique (question 6) : la boutique commande en ligne, le stock est **réservé dès la commande**, et chaque information circule automatiquement entre les systèmes.

## Architecture

```
  Responsables de boutique     Logisticiens        Fournisseur 2
        (navigateur)           (navigateur)        (SI externe)
             \                      |                   /
              \_____________ HTTP (port 8080) _________/
                                    |
              +------------- API Gateway (Traefik) ------------+  <--> auth-service <--> Keycloak
              |  point d'entrée unique, routage, répartition   |       (droits)       (IAM OIDC)
              |  de charge, contrôle des droits (forwardAuth)  |
              +--+---------+---------+----------+----------+---+
                 |         |         |          |          |
             portail   stock-service order-  logistics- connecteur-
              -b2b     (x1 à x3)    service   service    partenaires --> fichiers boutiques
                 |         |  REST ->  |          |          |          (JSON pour A, CSV pour B)
                 +---------+-----------+----------+----------+
                                    |
                       Broker RabbitMQ (exchange event_bus)
                                    |
                MySQL : 1 instance, 2 schémas (stock, orders)
```

| Conteneur | Rôle |
| --- | --- |
| `traefik` | API Gateway et reverse proxy : seule adresse publique, routage par chemin, répartition de charge, appel à auth-service pour chaque requête protégée |
| `keycloak` | Gestion des identités (IAM) : comptes, rôles, groupes, émission des jetons OIDC signés (RS256). Realm `surfwear` importé au démarrage depuis `infra/keycloak/` |
| `auth-service` | Façade entre Traefik et Keycloak : connexion, vérification de la signature des jetons avec les clés publiques de Keycloak (JWKS), contrôle des droits par chemin et par méthode |
| `portail-b2b` | Interface web des boutiques : stock, réservation, validation, suivi, alertes |
| `stock-service` | ERP Stocks : stock physique, réservé, disponible, à venir. Seul maître des réservations |
| `order-service` | ERP Ventes : les commandes et leur statut |
| `logistics-service` | Liste de préparation générée automatiquement, expédition et bon de livraison |
| `connecteur-partenaires` | Reçoit les expéditions du fournisseur 2 et traduit les expéditions vers le format de chaque boutique |
| `rabbitmq` | Broker de messages (événements asynchrones) |
| `mysql` | Base unique, un schéma et un utilisateur par service |

### Les flux

**Synchrones (REST)**, quand l'utilisateur attend une réponse tout de suite :

| Appel | Rôle autorisé | Effet |
| --- | --- | --- |
| `POST /api/auth/login` | public | Keycloak vérifie le compte, renvoie un jeton OIDC (et un cookie) |
| `GET /api/stock` | boutique, logisticien, commercial | Stock disponible et à venir |
| `POST /api/stock/reservations` | boutique | Réservation temporaire : **201** acceptée, **409** refusée avec la quantité restante et le délai |
| `POST /api/orders` | boutique | Valide les réservations cochées et crée la commande |
| `GET /api/orders?boutique=...` | boutique (seulement la sienne), commercial (toutes) | Suivi des commandes |
| `POST /logistics/api/orders/:id/ship` | logisticien | Expédition et bon de livraison |
| `POST /api/shipments` | fournisseur | Le fournisseur 2 déclare une expédition |

**Asynchrones (RabbitMQ, exchange `event_bus` de type topic)** :

| Événement | Publié par | Consommé par | Effet |
| --- | --- | --- | --- |
| `reservation.created` | stock-service | file `reservation_ttl_queue` (sans consommateur) | Au bout du délai, RabbitMQ renvoie le message en `reservation.expired` (dead-letter) |
| `reservation.expired` | RabbitMQ | stock-service | Libère le stock si la commande n'a pas été validée |
| `order.confirmed` | order-service | logistics-service | La commande arrive dans la liste de préparation |
| `order.shipped` | logistics-service, connecteur (fournisseur 2) | stock-service, order-service, connecteur | Sortie de stock, statut « expédiée », fichier envoyé à la boutique |
| `stock.low` | stock-service | portail-b2b | Alerte de stock bas |

### Format pivot

Les expéditions des deux fournisseurs circulent dans le même format JSON, avec les codes articles GTIN (standard GS1, le code-barres EAN) :

```json
{ "message_id": "uuid", "supplier": "surfwear", "order_id": 1, "boutique_id": "BOUTIQUE-A",
  "bl_number": "BL-1-59381", "lines": [{ "gtin": "3760123450034", "qty": 5 }], "shipped_at": "2026-12-07T21:00:59Z" }
```

Le connecteur le traduit pour chaque boutique (pattern Message Translator) : un JSON avec ses propres noms de champs pour la boutique A, un CSV séparé par des points-virgules pour la boutique B. Les fichiers arrivent dans `output/`.

### Ce qui garantit qu'un article n'est jamais promis deux fois

Le contrôle et la réservation se font en une seule requête SQL atomique :

```sql
UPDATE articles SET reserved = reserved + ? WHERE gtin = ? AND physical - reserved >= ?
```

Si aucune ligne n'est modifiée, le stock disponible ne suffit pas et la réservation est refusée (409). Deux demandes simultanées ne peuvent donc pas obtenir les mêmes articles.

## Démarrage

Prérequis : Docker avec Docker Compose v2 (Docker Desktop sous Windows et macOS). Ports libres : 8080, 8081, 8180, 3307, 15672. Keycloak met environ 30 s à démarrer.

Docker Desktop sous Windows en mode Hyper-V : placer le projet dans un dossier partagé (par défaut `Documents`), sinon les montages de `init.sql` et `output/` échouent. La VM demande 2 Go de RAM libres.

```bash
docker compose up -d --build
docker compose ps        # attendre que tout soit "healthy" (environ 30 s au premier lancement)
```

Pour voir les logs de tous les services pendant la démo :

```bash
docker compose logs -f stock-service order-service logistics-service connecteur-partenaires auth-service keycloak
```

Arrêter : `docker compose down`. Tout remettre à zéro (base comprise) : `docker compose down -v`.

### Adresses

| Adresse | Contenu |
| --- | --- |
| http://localhost:8080 | Portail B2B (page de connexion commune à tous les rôles) |
| http://localhost:8080/logistics/ | Écran du logisticien |
| http://localhost:8080/commercial.html | Écran du commercial (stock et commandes de toutes les boutiques) |
| http://localhost:8080/fournisseur.html | Écran du fournisseur 2 (déclarer une expédition) |
| http://localhost:8180 | Console Keycloak (`admin` / `admin`, realm `surfwear`) |
| http://localhost:8081 | Tableau de bord Traefik (routes, middlewares, instances) |
| http://localhost:15672 | Console RabbitMQ (`surfwear` / `surfwear`) |
| `localhost:3307` | MySQL (`root` / `root`) |

### Comptes de démo

Les comptes sont dans Keycloak (realm `surfwear`), plus en base. Mot de passe pour tous : `surf`.
Le rôle vient des rôles du realm ; la boutique vient du groupe Keycloak (`BOUTIQUE-A`, `BOUTIQUE-B`), qui donne aussi le rôle `boutique`.

| Identifiant | Personne | Rôle | Ce qu'il peut faire |
| --- | --- | --- | --- |
| `boutique-a` | Léa Martin, responsable de la boutique A (reçoit du JSON) | boutique | Stock, réservation, commande, suivi de ses commandes |
| `boutique-b` | Hugo Bernard, responsable de la boutique B (reçoit du CSV) | boutique | Idem, pour la boutique B |
| `commercial` | Claire Dubois | commercial | Lecture du stock, des alertes et des commandes de toutes les boutiques |
| `logisticien` | Marc Lefebvre | logisticien | Liste de préparation, expédition |
| `fournisseur2` | compte technique du fournisseur 2 | fournisseur | Déclaration d'expéditions via l'API |

## Scénarios de démonstration

Les scripts sont en bash (sous Windows : Git Bash). Ils utilisent `curl`.

Le délai d'expiration des réservations est de 60 s pour la démo (24 h en production). Pour le changer : `RESERVATION_TTL_SECONDS=30 docker compose up -d`.

### 1. Une commande de bout en bout

1. Sur http://localhost:8080, se connecter en `boutique-a`. Réserver par exemple 5 sweats et 2 leashs : ils apparaissent dans « Ma sélection » avec un compte à rebours.
2. Cocher les réservations et cliquer sur « Valider la commande ».
3. Dans un autre navigateur (ou après déconnexion), se connecter en `logisticien` : la commande est déjà dans la liste de préparation.
4. Cliquer sur « Colis prêt, expédier ».
5. Côté boutique : la commande passe en « Expédiée » avec son bon de livraison, et le stock physique a baissé. Le fichier `output/BOUTIQUE-A/surfwear-commande-1.json` est arrivé.

Logs attendus :

```
[STOCK] [RESERVATION] ACCEPTÉE #2 : BOUTIQUE-A réserve 5 x Sweat a capuche Hossegor (L), expire dans 60s
[ORDER] [COMMANDE] Commande 1 de BOUTIQUE-A enregistrée (2 ligne(s)) : order.confirmed publié
[LOGISTIQUE] [PREPARATION] Commande 1 de BOUTIQUE-A ajoutée à la liste de préparation
[LOGISTIQUE] [EXPEDITION] Commande 1 expédiée (BL-1-59381) : order.shipped publié par logisticien
[STOCK] [SORTIE-STOCK] Commande 1 expédiée : stock physique mis à jour, réservations soldées
[ORDER] [STATUT] Commande 1 : CONFIRMED -> SHIPPED (BL-1-59381)
[CONNECTEUR] [MESSAGE-TRANSLATOR] Expédition surfwear n°1 traduite en JSON pour BOUTIQUE-A
```

### 2. Deux boutiques veulent le même article en même temps

Il reste 10 pains de wax. La boutique A en demande 8, la boutique B en demande 6, au même instant :

```bash
./scripts/demo-double-reservation.sh
```

Une seule réservation passe (201). L'autre reçoit un 409 avec la quantité restante et la date d'arrivée de la production :

```
Boutique B : {"reservation_id":1,"qty":6,"status":"TEMPORARY",...}  -> HTTP 201
Boutique A : {"error":"Stock insuffisant","available":4,"message":"Seulement 4 disponible(s). 40 en production, arrivée prévue le 21/12/2026."}  -> HTTP 409
```

Sans validation, la réservation expire au bout du délai et le stock est libéré :

```
[STOCK] [EXPIRATION] Réservation #1 non validée : 6 x 3760123450010 libéré(s)
```

### 3. Un service tombe, rien n'est perdu

1. Côté boutique, réserver puis valider une commande.
2. Arrêter le stock-service :

   ```bash
   docker compose stop stock-service
   ```

3. Côté logisticien, expédier la commande. L'expédition fonctionne : le statut de la commande et le fichier boutique sont mis à jour. Dans la console RabbitMQ (onglet Queues), le message destiné au stock attend dans `stock_shipped_queue`.
4. Relancer le service :

   ```bash
   docker compose start stock-service
   ```

Attendre que le service redevienne « healthy » (une dizaine de secondes) avant de réserver à nouveau : d'ici là Traefik ne lui envoie pas de requête.

Le message est traité au redémarrage et le stock physique est mis à jour :

```
[STOCK] [SORTIE-STOCK] Commande 2 expédiée : stock physique mis à jour, réservations soldées
```

Chaque message porte un identifiant unique que le service enregistre : un message reçu deux fois n'est traité qu'une fois (log `[IDEMPOTENCE] Message ... déjà traité, ignoré`).

### 4. Droits et montée en charge

Contrôle des droits par la gateway (401 sans jeton, 403 si le rôle ou la boutique ne correspond pas) :

```bash
./scripts/demo-droits.sh
```

```
Boutique A, GET /api/orders?boutique=BOUTIQUE-B    -> 403
Boutique A, GET /logistics/api/orders              -> 403
Jeton falsifié, GET /api/stock                     -> 401
```

Trois instances du stock-service derrière la même adresse :

```bash
docker compose up -d --scale stock-service=3
./scripts/demo-scalabilite.sh
```

```
Appel 1 -> X-Instance: 4f2c1a9b7d10
Appel 2 -> X-Instance: 9b81e0c2f3aa
Appel 3 -> X-Instance: 1c7d55e2b904
```

Laisser quelques secondes à Traefik après le `--scale` : il n'ajoute une instance qu'une fois son healthcheck passé. Traefik détecte les nouvelles instances tout seul (onglet HTTP Services sur http://localhost:8081). Le portail affiche aussi l'instance qui a servi la page.

### 5. Le second fournisseur

```bash
./scripts/fournisseur2-expedition.sh BOUTIQUE-B
```

Ou depuis l'interface : se connecter en `fournisseur2` et remplir le formulaire.

Le fournisseur 2 se connecte avec son compte, envoie son expédition via la gateway, et la boutique B reçoit un CSV au même format que pour nos propres expéditions :

```
fournisseur;commande;bon_livraison;date;ean;quantite
fournisseur-2;F2-1080;F2-F2-1080;2026-12-07;4006381333931;12
```

Le stock-service et l'order-service ignorent ce message, qui ne concerne pas notre stock (pattern Message Filter).

## Conteneurisation (question 7)

- **Un conteneur par service**, chacun avec son Dockerfile (`services/<service>/Dockerfile`) : image `node:22-alpine`, dépendances de production seulement, exécution avec l'utilisateur non-root `node`, `HEALTHCHECK` sur `/health`.
- **Monorepo** : les services partagent le dossier `common/` (logs, connexion MySQL et RabbitMQ). Les images sont donc construites depuis la racine.
- **Orchestration avec Docker Compose** : MySQL et RabbitMQ ont un healthcheck, et les services ne démarrent qu'une fois l'infrastructure prête (`depends_on: condition: service_healthy`). Les services se reconnectent seuls s'ils perdent MySQL ou RabbitMQ, et `restart: unless-stopped` les relance.
- **Configuration par variables d'environnement** (identifiants, URL du broker, délai d'expiration, URL et realm Keycloak).
- **Seul Traefik publie un port applicatif** (8080). Les services ne sont joignables que par la gateway.

## Structure du dépôt

```
surfwear-interop/
├── docker-compose.yml
├── common/                      code partagé (logs, MySQL, RabbitMQ)
├── infra/mysql/init.sql         schémas, utilisateurs et données de démo
├── infra/keycloak/              realm surfwear : rôles, groupes, comptes
├── services/
│   ├── auth-service/
│   ├── portail-b2b/             + public/ (interface web)
│   ├── stock-service/
│   ├── order-service/
│   ├── logistics-service/       + public/ (écran logisticien)
│   └── connecteur-partenaires/
├── scripts/                     scénarios de démo
└── output/                      fichiers reçus par les boutiques
```

## Limites du prototype

- La base MySQL et la gateway sont chacune un point de défaillance unique. En production, on les doublerait.
- La liste de préparation du logisticien est gardée en mémoire : elle est vidée si le service redémarre (les commandes, elles, restent en base).
- L'ERP réel est simulé par le stock-service. Avec le vrai ERP, ce service passerait par son API, ou par des exports si l'ERP n'en a pas.
- Pas de HTTPS en local. En production, Traefik gère les certificats.
- Les « logiciels des boutiques » sont simulés par les fichiers déposés dans `output/`.
