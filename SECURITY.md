# Security policy

VM Manager is designed for a trusted home or lab network. It starts processes on your host, so please:

- Don't expose the web port (8080) directly to the internet; use a VPN such as Tailscale or WireGuard.
- Keep the runner bound to `127.0.0.1` unless you need otherwise, and keep `RUNNER_TOKEN` secret.
- Treat API tokens like passwords; revoke unused ones in **Settings & API**.

## Reporting a vulnerability

Please report it privately with GitHub's **Report a vulnerability** button on the Security tab instead of opening a public issue.
