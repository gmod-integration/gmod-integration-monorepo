# infra/monitoring

Monitoring for the production container (CT 115) on pve-colloc, in its **own** container (CT 120,
`10.10.10.30` on `vmbr1`) so it survives a production crash. Separate Terraform root and state from
`infra/proxmox` (which manages the dev container): a plan here can never touch production.

| Component         | Role                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prometheus        | scrapes everything below every 30s, evaluates `files/prometheus/rules/gmod.yml.tftpl`, keeps 30 days                                                    |
| blackbox exporter | probes the public endpoints **through Cloudflare** (`var.probes`): api `/v6` (`"status":"ok"`), websocket (expects `426`), website, docs, webhook relay |
| pve exporter      | Proxmox API with a read-only `gmod-monitoring@pve` token (PVEAuditor): node, storages, every guest                                                      |
| Alertmanager      | `critical` → Discord + email, `warning` → Discord only; resolved notifications too                                                                      |
| Grafana           | dashboard _gmod-integration overview_, provisioned from `files/grafana` (read-only in the UI)                                                           |

Not covered yet (needs exporters inside CT 115, i.e. a production compose change): per-container
restarts (e.g. a crash loop), Redis memory, MariaDB/Mongo, Traefik, logs (Loki).

## Apply

```sh
cloudflared access tcp --hostname pve-colloc.linv.dev/ssh --url 127.0.0.1:2222 &   # SSH to the node
export TF_VAR_proxmox_api_token="$(pass show proxmox/terraform-root-token)"
# Alerting secrets, e.g. from ~/.env.monitoring (DISCORD_WEBHOOK_URL, SMTP_*, ALERT_EMAIL_*):
set -a; . ~/.env.monitoring; set +a
export TF_VAR_discord_webhook_url="$DISCORD_WEBHOOK_URL" TF_VAR_smtp_host="$SMTP_HOST" TF_VAR_smtp_port="$SMTP_PORT" \
  TF_VAR_smtp_user="$SMTP_USER" TF_VAR_smtp_password="$SMTP_PASSWORD" \
  TF_VAR_alert_email_from="$ALERT_EMAIL_FROM" TF_VAR_alert_email_to="$ALERT_EMAIL_TO"
terraform init && terraform apply
```

Every change to a file under `files/` (or to a secret) re-runs `files/setup.sh` on the node: it
validates the Prometheus and Alertmanager configs (`promtool`, `amtool`) **before** recreating the stack.

## Access

Ports are only on `vmbr1` (not exposed to the internet):

```sh
terraform output -raw grafana_ssh_tunnel | sh    # then http://localhost:3000 (admin)
terraform output -raw grafana_admin_password
```

Test the alert path: `curl -XPOST localhost:9093/api/v2/alerts -H 'content-type: application/json' -d '[{"labels":{"alertname":"Test","severity":"critical"}}]'`
