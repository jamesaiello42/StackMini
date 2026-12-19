FROM node:26-alpine
# openssl makes the self-signed certificate when HTTPS=on
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
ENV PORT=8080 DATA_DIR=/data
# run as the image's unprivileged "node" user (uid 1000); 8080 needs no privileges.
# The app stays owned by root, but readable: files copied from an ExFAT drive arrive as 0700/0600.
RUN chmod -R a+rX /app && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
# a TCP check works for both HTTP and HTTPS
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "require('net').connect(process.env.PORT||8080,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"
CMD ["node", "src/server.js"]
