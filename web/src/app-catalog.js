// The Docker apps of an app server: what the picker shows, and the Compose file each one gets.
// The list is short on purpose: every app here has to be tried again now and then, because its maker
// changes the image. A server made with an app that has left the list keeps running it.
//
// port: the app's web page, published by the server and forwarded by StackMini. Every app has its
// own, so any of them can run together. ports: others it needs, also forwarded.
// secrets: passwords made inside the server at its first start (app-setup.js); StackMini doesn't
// store them. login: the user name, and which of the secrets is its password.
// memoryMB: what to add to the server's memory for it. Every image has an ARM64 and an x86-64 version.

const app = (id, name, category, about, port, memoryMB, services, more = {}) => ({ id, name, category, about, port, memoryMB, compose: services.replace(/^\n/, ''), ...more });
/** An app of the LinuxServer.io project: they all keep their settings in /config. */
const lsio = (id, name, category, about, port, inside, memoryMB, { image = id, volumes = [], environment = [], ...more } = {}) => app(id, name, category, about, port, memoryMB, `
services:
  ${id}:
    image: linuxserver/${image}:latest
    environment:
      PUID: "1000"
      PGID: "1000"${environment.map((e) => `\n      ${e}`).join('')}
    ports:
      - "${port}:${inside}"
    volumes:
      - ./config:/config${volumes.map((v) => `\n      - ${v}`).join('')}
    restart: unless-stopped
`, more);

const MEDIA = 'Media', PHOTOS = 'Photos', FILES = 'Files & documents', HOME = 'Smart home', WATCH = 'Monitoring', TOOLS = 'Tools', DEV = 'Development';
const MEDIA_DIR = '/srv/media:/media'; // shared by the media apps

export const APPS = [
  app('jellyfin', 'Jellyfin', MEDIA, 'Stream your own films, series and music to any device', 8096, 1024, `
services:
  jellyfin:
    image: jellyfin/jellyfin:latest
    ports:
      - "8096:8096"
    volumes:
      - ./config:/config
      - ./cache:/cache
      - ${MEDIA_DIR}
    restart: unless-stopped
`, { note: 'Put films and music in /srv/media on the server.' }),
  app('plex', 'Plex', MEDIA, 'Media server for films, series and music, with a Plex account', 32400, 1024, `
services:
  plex:
    image: plexinc/pms-docker:latest
    ports:
      - "32400:32400"
    volumes:
      - ./config:/config
      - ./transcode:/transcode
      - ${MEDIA_DIR}
    restart: unless-stopped
`, { path: '/web', note: 'Put films and music in /srv/media on the server.' }),
  app('immich', 'Immich', PHOTOS, 'Back up and search the photos and videos of your phone', 2283, 4096, `
services:
  server:
    image: ghcr.io/immich-app/immich-server:release
    ports:
      - "2283:2283"
    environment:
      DB_HOSTNAME: database
      DB_USERNAME: immich
      DB_PASSWORD: \${DB_PASSWORD}
      DB_DATABASE_NAME: immich
      REDIS_HOSTNAME: redis
      IMMICH_MACHINE_LEARNING_URL: http://machine-learning:3003
    volumes:
      - ./library:/data
    depends_on:
      - redis
      - database
    restart: unless-stopped
  machine-learning:
    image: ghcr.io/immich-app/immich-machine-learning:release
    volumes:
      - ./models:/cache
    restart: unless-stopped
  redis:
    image: valkey/valkey:9
    restart: unless-stopped
  database:
    image: ghcr.io/immich-app/postgres:19-vectorchord1.5.0
    environment:
      POSTGRES_USER: immich
      POSTGRES_PASSWORD: \${DB_PASSWORD}
      POSTGRES_DB: immich
      POSTGRES_INITDB_ARGS: --data-checksums
    volumes:
      - ./database:/var/lib/postgresql/data
    shm_size: 128mb
    restart: unless-stopped
`, { secrets: ['DB_PASSWORD'] }),
  app('nextcloud', 'Nextcloud', FILES, 'Your own cloud: files, calendar, contacts', 8880, 1024, `
services:
  nextcloud:
    image: nextcloud:stable
    ports:
      - "8880:80"
    environment:
      MYSQL_HOST: database
      MYSQL_DATABASE: nextcloud
      MYSQL_USER: nextcloud
      MYSQL_PASSWORD: \${DB_PASSWORD}
      NEXTCLOUD_ADMIN_USER: admin
      NEXTCLOUD_ADMIN_PASSWORD: \${PASSWORD}
      NEXTCLOUD_TRUSTED_DOMAINS: "*"
    volumes:
      - ./html:/var/www/html
    depends_on:
      - database
    restart: unless-stopped
  database:
    image: mariadb:11.8
    environment:
      MARIADB_DATABASE: nextcloud
      MARIADB_USER: nextcloud
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_RANDOM_ROOT_PASSWORD: "1"
    volumes:
      - ./database:/var/lib/mysql
    restart: unless-stopped
`, { secrets: ['PASSWORD', 'DB_PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
  app('syncthing', 'Syncthing', FILES, 'Keep folders the same on all your computers', 8384, 256, `
services:
  syncthing:
    image: syncthing/syncthing:latest
    ports:
      - "8384:8384"
      - "22000:22000"
    volumes:
      - ./data:/var/syncthing
    restart: unless-stopped
`, { ports: [22000], note: 'It has no password until you set one in its settings.' }),
  app('paperless', 'Paperless-ngx', FILES, 'Scan, search and archive your paper documents', 8010, 1536, `
services:
  paperless:
    image: paperlessngx/paperless-ngx:latest
    ports:
      - "8010:8000"
    environment:
      PAPERLESS_REDIS: redis://redis:6379
      PAPERLESS_ADMIN_USER: admin
      PAPERLESS_ADMIN_PASSWORD: \${PASSWORD}
      PAPERLESS_SECRET_KEY: \${SECRET_KEY}
    volumes:
      - ./data:/usr/src/paperless/data
      - ./media:/usr/src/paperless/media
      - ./consume:/usr/src/paperless/consume
    depends_on:
      - redis
    restart: unless-stopped
  redis:
    image: valkey/valkey:9
    restart: unless-stopped
`, { secrets: ['PASSWORD', 'SECRET_KEY'], login: { user: 'admin', secret: 'PASSWORD' } }),
  app('stirling-pdf', 'Stirling PDF', FILES, 'Merge, split, convert and sign PDF files', 8087, 1024, `
services:
  stirling-pdf:
    image: stirlingtools/stirling-pdf:latest
    ports:
      - "8087:8080"
    environment:
      SECURITY_ENABLELOGIN: "false"
    volumes:
      - ./configs:/configs
    restart: unless-stopped
`),

  app('home-assistant', 'Home Assistant', HOME, 'Control and automate the lights, heating and sensors at home', 8123, 1024, `
services:
  home-assistant:
    image: homeassistant/home-assistant:stable
    ports:
      - "8123:8123"
    volumes:
      - ./config:/config
    restart: unless-stopped
`),
  app('uptime-kuma', 'Uptime Kuma', WATCH, 'Checks your sites and devices, and warns when one is down', 3001, 384, `
services:
  uptime-kuma:
    image: louislam/uptime-kuma:2
    ports:
      - "3001:3001"
    volumes:
      - ./data:/app/data
    restart: unless-stopped
`),
  app('grafana', 'Grafana', WATCH, 'Dashboards and graphs from many sources', 3000, 512, `
services:
  grafana:
    image: grafana/grafana:latest
    user: "0:0"
    ports:
      - "3000:3000"
    environment:
      GF_SECURITY_ADMIN_PASSWORD: \${PASSWORD}
    volumes:
      - ./data:/var/lib/grafana
    restart: unless-stopped
`, { secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
  app('prometheus', 'Prometheus', WATCH, 'Collects measurements, for Grafana', 9090, 384, `
services:
  prometheus:
    image: prom/prometheus:latest
    user: "0:0"
    ports:
      - "9090:9090"
    volumes:
      - ./data:/prometheus
    restart: unless-stopped
`, { note: 'It has no password.' }),
  app('portainer', 'Portainer', TOOLS, 'Manage the server\'s Docker containers in the browser', 9000, 256, `
services:
  portainer:
    image: portainer/portainer-ce:lts
    command: ["--http-enabled", "--admin-password-file", "/run/secrets/password"]
    ports:
      - "9000:9000"
    secrets:
      - password
    volumes:
      - ./data:/data
      - /var/run/docker.sock:/var/run/docker.sock
    restart: unless-stopped
secrets:
  password:
    environment: PASSWORD
`, { secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
  app('pihole', 'Pi-hole', TOOLS, 'Blocks ads for your whole network (DNS)', 8088, 256, `
services:
  pihole:
    image: pihole/pihole:latest
    ports:
      - "8088:80"
      - "53:53/tcp"
      - "53:53/udp"
    environment:
      FTLCONF_webserver_api_password: \${PASSWORD}
      FTLCONF_dns_listeningMode: all
    volumes:
      - ./etc:/etc/pihole
    restart: unless-stopped
`, { path: '/admin/', secrets: ['PASSWORD'], login: { user: '', secret: 'PASSWORD' }, freesDns: true, note: 'Other devices can only use it for DNS when the server is on the Bridged network.' }),
  app('open-webui', 'Open WebUI with Ollama', TOOLS, 'Chat with AI models that run on the server itself', 8102, 6144, `
services:
  open-webui:
    image: openwebui/open-webui:latest
    ports:
      - "8102:8080"
    environment:
      OLLAMA_BASE_URL: http://ollama:11434
      WEBUI_SECRET_KEY: \${SECRET_KEY}
    volumes:
      - ./data:/app/backend/data
    depends_on:
      - ollama
    restart: unless-stopped
  ollama:
    image: ollama/ollama:latest
    volumes:
      - ./models:/root/.ollama
    restart: unless-stopped
`, { secrets: ['SECRET_KEY'], diskGB: 20, note: 'A server can\'t use the Mac\'s graphics chip, so only small models answer quickly.' }),

  app('gitea', 'Gitea', DEV, 'Your own small GitHub', 3003, 384, `
services:
  gitea:
    image: gitea/gitea:latest
    ports:
      - "3003:3000"
    volumes:
      - ./data:/data
    restart: unless-stopped
`),
  lsio('code-server', 'code-server', DEV, 'VS Code in the browser', 8443, 8443, 768, {
    environment: ['PASSWORD: ${PASSWORD}'], secrets: ['PASSWORD'], login: { user: '', secret: 'PASSWORD' } }),
  app('n8n', 'n8n', DEV, 'Automate work between hundreds of services', 5678, 768, `
services:
  n8n:
    image: n8nio/n8n:latest
    user: "0:0"
    ports:
      - "5678:5678"
    environment:
      N8N_SECURE_COOKIE: "false"
      N8N_USER_FOLDER: /data
    volumes:
      - ./data:/data
    restart: unless-stopped
`),
];

/** What the picker needs to know, without the Compose files. */
export const publicApps = () => APPS.map(({ compose, secrets, freesDns, login, ...a }) => ({ ...a, hasLogin: !!login }));
export const appById = (id) => APPS.find((a) => a.id === id);
