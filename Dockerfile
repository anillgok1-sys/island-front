FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
ENV PORT=3000
# Desteklenen ortam değişkenleri:
#   PORT            Dinlenecek port (varsayılan 3000)
#   MAX_ROOMS       Maksimum oda sayısı (varsayılan 40)
#   TRUST_PROXY     Ters proxy arkasında "true" yapın; X-Forwarded-For yalnızca
#                   güvenilir (loopback/özel ağ) ara katmandan gelirse dikkate alınır.
#                   Doğrudan genel internete açık konteynerlerde KAPALI bırakın.
#   ALLOWED_ORIGINS WebSocket Origin doğrulaması için virgülle ayrılmış liste
#                   (boşsa aynı köken ve Origin başlığı olmayan istemciler kabul edilir).
EXPOSE 3000
CMD ["node", "server/index.js"]
