# portail-b2b : Portail web des boutiques
# Construit depuis la racine du monorepo (pour copier le dossier common/)
FROM node:22-alpine
WORKDIR /app
COPY services/portail-b2b/package.json ./
RUN npm install --omit=dev
COPY common ./common
COPY services/portail-b2b/ ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "index.js"]
