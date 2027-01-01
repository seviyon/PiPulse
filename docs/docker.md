# Install

PiPulse runs in Docker only, on a 64-bit host (`arm64` or `amd64`): a Pi 3/4/5 on a 64-bit OS, or a PC. There is no apt package, `.deb` or tarball. For the certificate see [HTTPS](https.md).

```bash
curl -fsSLO https://github.com/seviyon/PiPulse/releases/latest/download/compose.yaml
mkdir -p config
docker compose up -d
docker compose logs pipulse-tls     # the CA fingerprint to check before you trust it
```

Then open `https://<host>:8889/`. To upgrade, download the new `compose.yaml` and run `docker compose up -d` again; data and certificates stay in their volumes. `docker compose down` removes the containers and keeps the data; `down --volumes` deletes it, CA included.

**Settings** go in `pipulse.env` next to `compose.yaml` ([every variable](../packaging/pipulse.env)); files they point at (password hash, rules, notify file, CA certificate) go in `config/`, which the server sees read-only at `/etc/pipulse`. After a change: `docker compose up -d`.

**Admin password** (without one the dashboard is read-only):

```bash
read -rs -p 'New PiPulse password: ' P; echo
printf '%s\n%s\n' "$P" "$P" | docker compose exec -T pipulse pipulse hash-password > config/admin.hash
unset P
sudo chown 999:999 config/admin.hash && sudo chmod 600 config/admin.hash
echo 'PIPULSE_ADMIN_PASSWORD_HASH_FILE=/etc/pipulse/admin.hash' >> pipulse.env
docker compose up -d --force-recreate pipulse
```

## How the compose file works

It runs three services. `pipulse-tls-init` is a one-shot that sets the owners and modes of two volumes (the only service with a capability, `CHOWN`). `pipulse-tls` is a sidecar that holds the CA key in its own `tls-ca` volume, makes the certificate and renews it every 6 hours. `pipulse` is the server: read-only, no capabilities, and it mounts only the certificate (`/tls`, read-only) and never the CA key. The server waits for the sidecar to be ready, but a failed renewal does not keep it from starting: that shows in `docker compose logs pipulse-tls`, `pipulse tls status` and `/api/health`. To use your own certificate instead, put the files in `config/` (the server sees them at `/etc/pipulse`), set `PIPULSE_TLS_CERT`, `PIPULSE_TLS_KEY` and, for a private CA, `PIPULSE_TLS_CA` in `pipulse.env`, and make the key readable by the container's `pipulse` user only: `sudo chown 999:999 config/<key> && sudo chmod 600 config/<key>` (a key readable by everyone is refused). No CA is made then, and the sidecar just stays idle.

- **The fingerprint:** `docker compose logs pipulse-tls` prints the CA fingerprint and what it covers on every start. Check it before you trust the CA, then `docker compose exec pipulse pipulse tls export-ca`.
- **Cover an IP range:** `docker compose run --rm pipulse-tls pipulse tls new-ca --subnet 192.168.1.0/24 --yes` (a container can't ask your terminal for confirmation, so `--yes` is the consent; the same consequence text applies), then `docker compose restart pipulse`. A fresh volume covers names only; `PIPULSE_TLS_SUBNETS` in `pipulse.env` sets ranges for the first start.
- **The sidecar shares the host network** (to see the host name and default-route address) and opens no sockets; that is a code-level guarantee (a test keeps network modules out of it), not a container boundary.
- **Rotating the CA:** after `new-ca` or `restore-ca` the server's health check may report unhealthy for about two minutes. The new CA is on disk at once, but the server keeps serving the old certificate until its reload (two polls a minute apart). The check tolerates this for ten minutes when the running server says it still serves the previous certificate; a certificate that stays unverifiable longer is a real failure.
- **Stopping:** the `pipulse-tls` sidecar stops on `docker compose stop` without waiting for the timeout (it handles SIGTERM and finishes a renewal in progress first).
- **Clock:** the compose file mounts `/run/systemd/timesync` so certificates are only issued on a synchronized clock. On a chrony or ntpd host, delete that mount (twice in the file) and set `PIPULSE_TLS_CLOCK=trust` in `pipulse.env`.
- **An existing database counts as an upgrade:** copying an old database into a fresh setup stays on HTTP, with the line to enable HTTPS in the logs: `docker compose run --rm pipulse-tls pipulse tls enable --yes`, then `docker compose restart pipulse`. A plain `docker run` needs `PIPULSE_TLS=off` or your own certificate, and refuses to start otherwise.
- **Upgrading an existing Docker install to 0.7.0:** the image no longer starts without HTTPS set up, so pulling `:latest` and keeping the old `compose.yaml` makes the server stop at start with "no HTTPS certificate is set up" and restart in a loop (monitoring stops until you fix it). Either download the current [`compose.yaml`](../compose.yaml) (it adds the `pipulse-tls` sidecar and its volumes; your database volume is kept, so the install stays on plain HTTP until you run `docker compose run --rm pipulse-tls pipulse tls enable --yes` and `docker compose restart pipulse`), or keep the old file and add `PIPULSE_TLS=off` to its environment.
- `PIPULSE_TLS=off` in `pipulse.env` makes the sidecar make no CA and the server serve HTTP.

The compose file shares the host's network and mounts `/boot/firmware`, `/etc/os-release` and the Pi model read-only, so the readings are the host's, not the container's; core voltage and throttling need the Pi firmware and show "Not available in Docker". The server's health check (`/api/health`) shows up in Docker, Dockhand and Portainer. Keep it on your LAN.
