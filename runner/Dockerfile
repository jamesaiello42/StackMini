# Runner image for LINUX hosts only (uses /dev/kvm).
# On a Mac the runner must run natively; see runner/scripts/install-macos.sh.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      qemu-system-x86 qemu-system-arm qemu-utils ovmf qemu-efi-aarch64 swtpm \
    && rm -rf /var/lib/apt/lists/*
# bridged networking: let qemu-bridge-helper attach VMs to host bridges (e.g. br0)
RUN mkdir -p /etc/qemu && echo 'allow all' > /etc/qemu/bridge.conf
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY firmware ./firmware
ENV VMM_DATA_DIR=/data RUNNER_PORT=7070
CMD ["node", "src/server.js"]
