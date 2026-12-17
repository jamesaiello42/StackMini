FROM node:22-alpine
# openssl makes the self-signed certificate when HTTPS=on
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
ENV PORT=8080 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
# a TCP check works for both HTTP and HTTPS
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "require('net').connect(process.env.PORT||8080,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"
CMD ["node", "src/server.js"]
