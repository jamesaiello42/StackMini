// The Docker apps of an app server: what the picker shows, and the Compose file each one gets.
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

const MEDIA = 'Media', PHOTOS = 'Photos', DOWNLOADS = 'Downloads', FILES = 'Files & documents', HOME = 'Smart home', NOTES = 'Notes & reading', WATCH = 'Monitoring', TOOLS = 'Tools', DEV = 'Development';
const MEDIA_DIR = '/srv/media:/media'; // shared by the media and download apps, so one finds what another saved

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
  app('navidrome', 'Navidrome', MEDIA, 'Stream your music collection, also to Subsonic apps', 4533, 256, `
services:
  navidrome:
    image: deluan/navidrome:latest
    ports:
      - "4533:4533"
    volumes:
      - ./data:/data
      - /srv/media/music:/music:ro
    restart: unless-stopped
`, { note: 'Put music in /srv/media/music on the server.' }),
  app('audiobookshelf', 'Audiobookshelf', MEDIA, 'Audiobooks and podcasts that remember where you were', 13378, 256, `
services:
  audiobookshelf:
    image: advplyr/audiobookshelf:latest
    ports:
      - "13378:80"
    volumes:
      - ./config:/config
      - ./metadata:/metadata
      - ${MEDIA_DIR}
    restart: unless-stopped
`),
  app('kavita', 'Kavita', MEDIA, 'Read comics, manga and e-books in the browser', 5000, 512, `
services:
  kavita:
    image: jvmilazz0/kavita:latest
    ports:
      - "5000:5000"
    volumes:
      - ./config:/kavita/config
      - ${MEDIA_DIR}
    restart: unless-stopped
`),
  lsio('tautulli', 'Tautulli', MEDIA, 'Statistics about what is played on Plex', 8181, 8181, 256),
  app('seerr', 'Seerr', MEDIA, 'Let others ask for films and series (was Overseerr and Jellyseerr)', 5055, 512, `
services:
  seerr:
    image: seerr/seerr:latest
    init: true
    user: "0:0"
    ports:
      - "5055:5055"
    volumes:
      - ./config:/app/config
    restart: unless-stopped
`),
  lsio('sonarr', 'Sonarr', MEDIA, 'Keeps track of TV series', 8989, 8989, 384, { volumes: [MEDIA_DIR] }),
  lsio('radarr', 'Radarr', MEDIA, 'Keeps track of films', 7878, 7878, 384, { volumes: [MEDIA_DIR] }),
  lsio('lidarr', 'Lidarr', MEDIA, 'Keeps track of music', 8686, 8686, 384, { volumes: [MEDIA_DIR] }),
  lsio('bazarr', 'Bazarr', MEDIA, 'Finds subtitles for Sonarr and Radarr', 6767, 6767, 384, { volumes: [MEDIA_DIR] }),
  lsio('prowlarr', 'Prowlarr', MEDIA, 'One place for the indexers of Sonarr, Radarr and Lidarr', 9696, 9696, 384),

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
  app('photoprism', 'PhotoPrism', PHOTOS, 'Browse and search a photo collection', 2342, 3072, `
services:
  photoprism:
    image: photoprism/photoprism:latest
    ports:
      - "2342:2342"
    environment:
      PHOTOPRISM_ADMIN_USER: admin
      PHOTOPRISM_ADMIN_PASSWORD: \${PASSWORD}
      PHOTOPRISM_DATABASE_DRIVER: sqlite
      PHOTOPRISM_DISABLE_TLS: "true"
    volumes:
      - ./originals:/photoprism/originals
      - ./storage:/photoprism/storage
    restart: unless-stopped
`, { secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),

  lsio('qbittorrent', 'qBittorrent', DOWNLOADS, 'BitTorrent client with a web page', 8085, 8085, 384, {
    environment: ['WEBUI_PORT: "8085"'], volumes: ['/srv/media/downloads:/downloads'], note: 'Its first password is in its log. The user name is admin.' }),
  lsio('transmission', 'Transmission', DOWNLOADS, 'Simple BitTorrent client', 9091, 9091, 256, {
    environment: ['USER: admin', 'PASS: ${PASSWORD}'], volumes: ['/srv/media/downloads:/downloads'], secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
  app('metube', 'MeTube', DOWNLOADS, 'Save videos from YouTube and other sites', 8081, 256, `
services:
  metube:
    image: alexta69/metube:latest
    ports:
      - "8081:8081"
    volumes:
      - /srv/media/downloads:/downloads
    restart: unless-stopped
`),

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
  app('filebrowser', 'FileBrowser', FILES, 'Browse, upload and share the files on the server', 8082, 256, `
services:
  filebrowser:
    image: gtstef/filebrowser:stable
    user: "0:0"
    ports:
      - "8082:80"
    environment:
      FILEBROWSER_ADMIN_PASSWORD: \${PASSWORD}
      FILEBROWSER_CONFIG: /home/filebrowser/config.yaml
    volumes:
      - ./data:/home/filebrowser/data
      - /srv:/srv
    restart: unless-stopped
`, { secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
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
  app('node-red', 'Node-RED', HOME, 'Connect devices and services by drawing flows', 1880, 256, `
services:
  node-red:
    image: nodered/node-red:latest
    user: "0:0"
    ports:
      - "1880:1880"
    volumes:
      - ./data:/data
    restart: unless-stopped
`, { note: 'It has no password until you set one in its settings.' }),
  app('esphome', 'ESPHome', HOME, 'Make and update your own ESP32 and ESP8266 devices', 6052, 1024, `
services:
  esphome:
    image: esphome/esphome:latest
    ports:
      - "6052:6052"
    volumes:
      - ./config:/config
    restart: unless-stopped
`, { note: 'It has no password.' }),

  app('memos', 'Memos', NOTES, 'Quick notes, like a private timeline', 5230, 256, `
services:
  memos:
    image: neosmemo/memos:stable
    user: "0:0"
    ports:
      - "5230:5230"
    volumes:
      - ./data:/var/opt/memos
    restart: unless-stopped
`),
  app('trilium', 'Trilium', NOTES, 'A large notebook, ordered as a tree', 8094, 384, `
services:
  trilium:
    image: triliumnext/trilium:latest
    ports:
      - "8094:8080"
    volumes:
      - ./data:/home/node/trilium-data
    restart: unless-stopped
`),
  app('wikijs', 'Wiki.js', NOTES, 'A wiki for your family or team', 3002, 768, `
services:
  wiki:
    image: requarks/wiki:2
    ports:
      - "3002:3000"
    environment:
      DB_TYPE: postgres
      DB_HOST: database
      DB_PORT: "5432"
      DB_NAME: wiki
      DB_USER: wiki
      DB_PASS: \${DB_PASSWORD}
    depends_on:
      - database
    restart: unless-stopped
  database:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: wiki
      POSTGRES_USER: wiki
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - ./database:/var/lib/postgresql/data
    restart: unless-stopped
`, { secrets: ['DB_PASSWORD'] }),
  app('freshrss', 'FreshRSS', NOTES, 'Follow news sites and blogs in one place', 8095, 256, `
services:
  freshrss:
    image: freshrss/freshrss:latest
    ports:
      - "8095:80"
    environment:
      CRON_MIN: "3,33"
    volumes:
      - ./data:/var/www/FreshRSS/data
      - ./extensions:/var/www/FreshRSS/extensions
    restart: unless-stopped
`),
  app('linkding', 'linkding', NOTES, 'Bookmarks with tags and search', 9092, 384, `
services:
  linkding:
    image: sissbruecker/linkding:latest
    ports:
      - "9092:9090"
    environment:
      LD_SUPERUSER_NAME: admin
      LD_SUPERUSER_PASSWORD: \${PASSWORD}
    volumes:
      - ./data:/etc/linkding/data
    restart: unless-stopped
`, { secrets: ['PASSWORD'], login: { user: 'admin', secret: 'PASSWORD' } }),
  lsio('calibre-web', 'Calibre-Web', NOTES, 'Your Calibre e-book library in the browser', 8083, 8083, 512, {
    volumes: ['/srv/media/books:/books'], note: 'The first sign-in is admin with the password admin123. Change it right away.' }),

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
  app('netdata', 'Netdata', WATCH, 'Live graphs of everything the server does', 19999, 512, `
services:
  netdata:
    image: netdata/netdata:stable
    pid: host
    ports:
      - "19999:19999"
    cap_add:
      - SYS_PTRACE
      - SYS_ADMIN
    security_opt:
      - apparmor:unconfined
    volumes:
      - ./config:/etc/netdata
      - ./lib:/var/lib/netdata
      - /etc/os-release:/host/etc/os-release:ro
      - /proc:/host/proc:ro
      - /sys:/host/sys:ro
    restart: unless-stopped
`, { note: 'It has no password.' }),
  app('beszel', 'Beszel', WATCH, 'Light monitoring of your servers and their containers', 8090, 128, `
services:
  beszel:
    image: henrygd/beszel:latest
    ports:
      - "8090:8090"
    volumes:
      - ./data:/beszel_data
    restart: unless-stopped
`),
  app('changedetection', 'changedetection.io', WATCH, 'Tells you when a web page changes, such as a price', 5001, 384, `
services:
  changedetection:
    image: dgtlmoon/changedetection.io:latest
    ports:
      - "5001:5000"
    volumes:
      - ./data:/datastore
    restart: unless-stopped
`, { note: 'It has no password until you set one in its settings.' }),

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
  lsio('heimdall', 'Heimdall', TOOLS, 'A start page with links to all your apps', 8091, 80, 256),
  app('dashy', 'Dashy', TOOLS, 'A start page you can shape as you like', 8092, 768, `
services:
  dashy:
    image: lissy93/dashy:latest
    ports:
      - "8092:8080"
    restart: unless-stopped
`),
  app('ntfy', 'ntfy', TOOLS, 'Send notifications to your phone from any script', 8089, 128, `
services:
  ntfy:
    image: binwiederhier/ntfy:latest
    command: serve
    ports:
      - "8089:80"
    volumes:
      - ./cache:/var/cache/ntfy
      - ./etc:/etc/ntfy
    restart: unless-stopped
`),
  app('searxng', 'SearXNG', TOOLS, 'Private web search that asks many search engines', 8103, 384, `
services:
  searxng:
    image: searxng/searxng:latest
    ports:
      - "8103:8080"
    environment:
      SEARXNG_SECRET: \${SECRET_KEY}
    volumes:
      - ./config:/etc/searxng
    restart: unless-stopped
`, { secrets: ['SECRET_KEY'] }),
  app('it-tools', 'IT Tools', TOOLS, 'Handy converters and generators for developers', 8099, 64, `
services:
  it-tools:
    image: corentinth/it-tools:latest
    ports:
      - "8099:80"
    restart: unless-stopped
`),
  app('excalidraw', 'Excalidraw', TOOLS, 'A whiteboard for quick sketches', 8097, 64, `
services:
  excalidraw:
    image: excalidraw/excalidraw:latest
    ports:
      - "8097:80"
    restart: unless-stopped
`),
  app('drawio', 'draw.io', TOOLS, 'Diagrams and flow charts', 8098, 512, `
services:
  drawio:
    image: jgraph/drawio:latest
    ports:
      - "8098:8080"
    restart: unless-stopped
`),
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
  app('jenkins', 'Jenkins', DEV, 'Build and test software automatically', 8101, 1024, `
services:
  jenkins:
    image: jenkins/jenkins:lts
    user: "0:0"
    ports:
      - "8101:8080"
    volumes:
      - ./home:/var/jenkins_home
    restart: unless-stopped
`, { note: 'Its first password is in its log.' }),
  app('wordpress', 'WordPress', DEV, 'Make a website or blog', 8100, 512, `
services:
  wordpress:
    image: wordpress:latest
    ports:
      - "8100:80"
    environment:
      WORDPRESS_DB_HOST: database
      WORDPRESS_DB_NAME: wordpress
      WORDPRESS_DB_USER: wordpress
      WORDPRESS_DB_PASSWORD: \${DB_PASSWORD}
    volumes:
      - ./html:/var/www/html
    depends_on:
      - database
    restart: unless-stopped
  database:
    image: mariadb:11.8
    environment:
      MARIADB_DATABASE: wordpress
      MARIADB_USER: wordpress
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_RANDOM_ROOT_PASSWORD: "1"
    volumes:
      - ./database:/var/lib/mysql
    restart: unless-stopped
`, { secrets: ['DB_PASSWORD'], note: 'It remembers the address you first open it with.' }),
];

/** What the picker needs to know, without the Compose files. */
export const publicApps = () => APPS.map(({ compose, secrets, freesDns, login, ...a }) => ({ ...a, hasLogin: !!login }));
export const appById = (id) => APPS.find((a) => a.id === id);
