// Fake internet: a small helper VM that pretends to be the internet for isolated VMs.
//
// The helper is an Ubuntu VM set up once with internet (Quick Create + the cloud-config below),
// which then powers itself off. "Finish setup" moves it to the internal network "fakenet" and
// isolates it, so from then on it never reaches the Mac, the LAN or the real internet.
//
// On the fakenet network the helper is 10.66.0.1. dnsmasq hands out addresses by DHCP, with
// the helper as router and DNS server, and resolves every DNS name to 10.66.0.1. INetSim answers
// whatever a VM then asks for: web, mail, FTP, IRC and NTP get fake replies. Any
// other address a VM tries is redirected to the helper too (iptables DNAT), and every new
// connection is logged (kernel log lines starting "fakenet "), so a report can list what a
// program tried to reach. INetSim's own logs are in /var/log/inetsim.
export const FAKENET = { network: 'fakenet', address: '10.66.0.1', prefix: 24, dhcpFrom: '10.66.0.100', dhcpTo: '10.66.0.199' };

export const INETSIM_CONF = [
  '# StackMini fake internet (see web/src/fakenet.js)',
  ...['http', 'https', 'smtp', 'smtps', 'pop3', 'pop3s', 'ftp', 'irc', 'ntp', 'dummy_tcp', 'dummy_udp'].map((s) => `start_service ${s}`),
  `service_bind_address ${FAKENET.address}`,
  // a web server that answers every address: known file types get a sample file, the rest a page
  ...['http', 'https'].flatMap((s) => [
    ...[['txt', 'sample.txt', 'text/plain'], ['htm', 'sample.html', 'text/html'], ['html', 'sample.html', 'text/html'], ['php', 'sample.html', 'text/html'],
      ['gif', 'sample.gif', 'image/gif'], ['jpg', 'sample.jpg', 'image/jpeg'], ['jpeg', 'sample.jpg', 'image/jpeg'], ['png', 'sample.png', 'image/png'],
      ['bmp', 'sample.bmp', 'image/x-ms-bmp'], ['ico', 'favicon.ico', 'image/x-icon'], ['exe', 'sample_gui.exe', 'x-msdos-program'], ['com', 'sample_gui.exe', 'x-msdos-program'],
    ].map((x) => `${s}_fakefile ${x.join(' ')}`),
    `${s}_default_fakefile sample.html text/html`,
  ]),
  '',
].join('\n');

// Runs at every boot once setup has finished (/etc/fakenet/ready): this VM is the network.
export const FAKENET_UP = `#!/bin/sh
# StackMini fake internet: take over the only network card (see web/src/fakenet.js)
set -eu
[ -f /etc/fakenet/ready ] || exit 0
IF=
for d in /sys/class/net/*; do n=\${d##*/}; [ "$n" = lo ] || { IF=$n; break; }; done
[ -n "$IF" ] || { echo "fakenet: no network card"; exit 1; }
# no normal network setup on this card: this VM is the network
systemctl stop systemd-networkd.socket systemd-networkd.service 2>/dev/null || true
ip addr flush dev "$IF"
ip addr add ${FAKENET.address}/${FAKENET.prefix} dev "$IF"
ip link set "$IF" up
sysctl -qw net.ipv4.ip_forward=0
iptables -t nat -F PREROUTING
# DHCP goes straight to dnsmasq; everything else is logged, then answered here
iptables -t nat -A PREROUTING -i "$IF" -p udp --dport 67 -j RETURN
iptables -t nat -A PREROUTING -i "$IF" -j LOG --log-prefix "fakenet " --log-level info
iptables -t nat -A PREROUTING -i "$IF" ! -d ${FAKENET.address} -j DNAT --to-destination ${FAKENET.address}
# INetSim's own DNS server doesn't run with Ubuntu 24.04's Net::DNS, so dnsmasq answers names too
dnsmasq --no-resolv --no-hosts --address=/#/${FAKENET.address} --log-queries --interface="$IF" --bind-interfaces --dhcp-range=${FAKENET.dhcpFrom},${FAKENET.dhcpTo},12h \\
  --dhcp-option=3,${FAKENET.address} --dhcp-option=6,${FAKENET.address} --log-dhcp --pid-file=/run/fakenet-dnsmasq.pid
`;

const UNIT_UP = `[Unit]
Description=StackMini fake internet: network
ConditionPathExists=/etc/fakenet/ready
After=network-pre.target
Before=fakenet-inetsim.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/fakenet-up

[Install]
WantedBy=multi-user.target
`;

const UNIT_INETSIM = `[Unit]
Description=StackMini fake internet: INetSim
ConditionPathExists=/etc/fakenet/ready
Requires=fakenet.service
After=fakenet.service

[Service]
ExecStart=/usr/bin/inetsim --config=/etc/fakenet/inetsim.conf
Restart=on-failure

[Install]
WantedBy=multi-user.target
`;

const block = (text, indent = '      ') => text.split('\n').map((l) => (l ? indent + l : '')).join('\n');

/** The cloud-config for the helper's one-time setup. It powers the VM off when it's done. */
export function fakenetUserData() {
  const files = [
    ['/usr/local/sbin/fakenet-up', FAKENET_UP, '0755'],
    ['/etc/fakenet/inetsim.conf', INETSIM_CONF, '0644'],
    ['/etc/systemd/system/fakenet.service', UNIT_UP, '0644'],
    ['/etc/systemd/system/fakenet-inetsim.service', UNIT_INETSIM, '0644'],
  ];
  return [
    '#cloud-config',
    'hostname: fake-internet',
    // nobody logs in: StackMini reads its logs through the guest agent
    'ssh_pwauth: false',
    'package_update: true',
    'packages: [inetsim, dnsmasq-base, iptables, qemu-guest-agent]',
    'write_files:',
    ...files.flatMap(([p, text, mode]) => [`  - path: ${p}`, `    permissions: "${mode}"`, '    content: |', block(text)]),
    'runcmd:',
    // the package's own INetSim listens on 127.0.0.1 with its default settings: ours replaces it
    '  - [systemctl, disable, --now, inetsim]',
    '  - [systemctl, daemon-reload]',
    // nothing brings this VM "online" after setup: without this, every start waits 2 minutes
    '  - [systemctl, mask, systemd-networkd-wait-online.service]',
    '  - [systemctl, enable, fakenet.service, fakenet-inetsim.service, qemu-guest-agent]',
    // after setup this VM has no other network: no DHCP client waiting for a server at boot
    '  - [rm, -f, /etc/netplan/50-cloud-init.yaml]',
    '  - [sh, -c, "echo \'network: {config: disabled}\' > /etc/cloud/cloud.cfg.d/99-fakenet.cfg"]',
    // ready only if everything installed, and only then does it shut down: StackMini takes that as done
    '  - [sh, -c, "command -v inetsim && command -v dnsmasq && command -v iptables && touch /etc/fakenet/ready"]',
    'power_state:',
    '  mode: poweroff',
    '  message: Fake internet set up',
    '  condition: test -f /etc/fakenet/ready',
    '',
  ].join('\n');
}
