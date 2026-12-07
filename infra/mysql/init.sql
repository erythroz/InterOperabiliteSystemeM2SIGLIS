-- Une seule instance MySQL, un schéma par service.
-- Chaque service a son propre utilisateur, qui n'a de droits que sur son schéma.

CREATE DATABASE IF NOT EXISTS auth;
CREATE DATABASE IF NOT EXISTS stock;
CREATE DATABASE IF NOT EXISTS orders;

CREATE USER IF NOT EXISTS 'auth_user'@'%'  IDENTIFIED BY 'auth_pwd';
CREATE USER IF NOT EXISTS 'stock_user'@'%' IDENTIFIED BY 'stock_pwd';
CREATE USER IF NOT EXISTS 'order_user'@'%' IDENTIFIED BY 'order_pwd';

GRANT ALL PRIVILEGES ON auth.*   TO 'auth_user'@'%';
GRANT ALL PRIVILEGES ON stock.*  TO 'stock_user'@'%';
GRANT ALL PRIVILEGES ON orders.* TO 'order_user'@'%';
FLUSH PRIVILEGES;

-- ---------------------------------------------------------------
-- Schéma auth : comptes et rôles
-- ---------------------------------------------------------------
USE auth;

CREATE TABLE IF NOT EXISTS users (
  username      VARCHAR(50)  PRIMARY KEY,
  password_hash CHAR(64)     NOT NULL,
  role          ENUM('boutique','logisticien','fournisseur') NOT NULL,
  boutique_id   VARCHAR(30)  NULL
);

-- Mot de passe de démo pour tous les comptes : surf
INSERT IGNORE INTO users (username, password_hash, role, boutique_id) VALUES
  ('boutique-a',   SHA2('surf', 256), 'boutique',    'BOUTIQUE-A'),
  ('boutique-b',   SHA2('surf', 256), 'boutique',    'BOUTIQUE-B'),
  ('logisticien',  SHA2('surf', 256), 'logisticien', NULL),
  ('fournisseur2', SHA2('surf', 256), 'fournisseur', NULL);

-- ---------------------------------------------------------------
-- Schéma stock : ERP Stocks
-- disponible = physique - réservé (calculé, jamais stocké)
-- ---------------------------------------------------------------
USE stock;

CREATE TABLE IF NOT EXISTS articles (
  gtin            CHAR(13)     PRIMARY KEY,
  name            VARCHAR(100) NOT NULL,
  physical        INT          NOT NULL DEFAULT 0,
  reserved        INT          NOT NULL DEFAULT 0,
  incoming        INT          NOT NULL DEFAULT 0,
  incoming_date   DATE         NULL,
  alert_threshold INT          NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS reservations (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  gtin        CHAR(13)    NOT NULL,
  boutique_id VARCHAR(30) NOT NULL,
  qty         INT         NOT NULL,
  status      ENUM('TEMPORARY','CONFIRMED','EXPIRED','CONSUMED') NOT NULL DEFAULT 'TEMPORARY',
  created_at  TIMESTAMP   DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id VARCHAR(64) PRIMARY KEY
);

-- Le pain de wax (10 en stock) sert à la démo de double réservation.
INSERT IGNORE INTO articles (gtin, name, physical, reserved, incoming, incoming_date, alert_threshold) VALUES
  ('3760123450010', 'Wax Surf Base (pain)',         10, 0, 40, DATE_ADD(CURDATE(), INTERVAL 14 DAY), 3),
  ('3760123450027', 'T-shirt Logo Vague (M)',      120, 0,  0, NULL,                                 20),
  ('3760123450034', 'Sweat a capuche Hossegor (L)', 35, 0, 50, DATE_ADD(CURDATE(), INTERVAL 21 DAY), 10),
  ('3760123450041', 'Leash 7 pieds',                18, 0,  0, NULL,                                  5),
  ('3760123450058', 'Casquette Spot',               60, 0,  0, NULL,                                 10);

-- ---------------------------------------------------------------
-- Schéma orders : ERP Ventes
-- ---------------------------------------------------------------
USE orders;

CREATE TABLE IF NOT EXISTS orders (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  boutique_id VARCHAR(30) NOT NULL,
  status      ENUM('CONFIRMED','SHIPPED') NOT NULL DEFAULT 'CONFIRMED',
  bl_number   VARCHAR(40) NULL,
  created_at  TIMESTAMP   DEFAULT CURRENT_TIMESTAMP,
  shipped_at  TIMESTAMP   NULL
);

CREATE TABLE IF NOT EXISTS order_lines (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  order_id       INT      NOT NULL,
  gtin           CHAR(13) NOT NULL,
  qty            INT      NOT NULL,
  reservation_id INT      NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id VARCHAR(64) PRIMARY KEY
);
