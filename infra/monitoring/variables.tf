# --- Proxmox access (same values as infra/proxmox) ---------------------------------------------

variable "proxmox_endpoint" {
  description = "Proxmox API URL, e.g. https://pve-colloc.linv.dev/"
  type        = string
}

variable "proxmox_api_token_id" {
  description = "API token id (user@realm!tokenid). Not secret."
  type        = string
  default     = "root@pam!terraform"
}

variable "proxmox_api_token" {
  description = "API token secret (the UUID part only). Usually TF_VAR_proxmox_api_token from pass."
  type        = string
  sensitive   = true
}

variable "proxmox_insecure" {
  description = "Skip TLS verification of the Proxmox API."
  type        = bool
  default     = false
}

variable "node_name" {
  description = "Proxmox node name."
  type        = string
  default     = "pve-colloc"
}

variable "ssh_host" {
  description = "SSH address of the Proxmox node (127.0.0.1 when going through the cloudflared tunnel)."
  type        = string
  default     = "127.0.0.1"
}

variable "ssh_port" {
  description = "SSH port of the Proxmox node (2222 with the cloudflared tunnel)."
  type        = number
  default     = 2222
}

# --- Container ---------------------------------------------------------------------------------

variable "vm_id" {
  description = "VMID of the monitoring container."
  type        = number
  default     = 120
}

variable "hostname" {
  type    = string
  default = "gmod-monitoring"
}

variable "template_file_id" {
  description = "LXC template (already present on the node)."
  type        = string
  default     = "local:vztmpl/ubuntu-24.04-standard_24.04-2_amd64.tar.zst"
}

variable "datastore_id" {
  type    = string
  default = "nvme"
}

variable "bridge" {
  type    = string
  default = "vmbr1"
}

variable "ipv4_address" {
  description = "Static address of the container, in the vmbr1 subnet (CIDR)."
  type        = string
  default     = "10.10.10.30/24"
}

variable "gateway" {
  description = "vmbr1 address on the node (NAT to the internet, and Proxmox API for pve-exporter)."
  type        = string
  default     = "10.10.10.1"
}

variable "dns_servers" {
  type    = list(string)
  default = ["1.1.1.1", "1.0.0.1"]
}

variable "cores" {
  type    = number
  default = 2
}

variable "memory_mb" {
  type    = number
  default = 2048
}

variable "rootfs_size_gb" {
  description = "Root disk: OS + Docker images + 30 days of Prometheus data."
  type        = number
  default     = 24
}

variable "ssh_public_keys" {
  description = "Public keys allowed to SSH into the container as root."
  type        = list(string)
  default     = []
}

# --- What to monitor ---------------------------------------------------------------------------

variable "monitored_vm_id" {
  description = "VMID of the production container (gmod-integration-prod)."
  type        = number
  default     = 115
}

variable "probes" {
  description = "Public endpoints probed every 30s through Cloudflare (the real user path)."
  type = list(object({
    name     = string
    url      = string
    module   = string # http_2xx, http_2xx_json_ok (body has "status":"ok"), http_websocket (expects 426)
    severity = string # critical or warning
  }))
  default = [
    { name = "api", url = "https://api.gmod-integration.com/v6", module = "http_2xx_json_ok", severity = "critical" },
    { name = "websocket", url = "https://ws.gmod-integration.com/", module = "http_websocket", severity = "critical" },
    { name = "website", url = "https://gmod-integration.com/", module = "http_2xx", severity = "warning" },
    { name = "docs", url = "https://docs.gmod-integration.com/", module = "http_2xx", severity = "warning" },
    { name = "webhook-relay", url = "https://ca-webhook.gmod-integration.com/", module = "http_2xx", severity = "warning" },
  ]
}

variable "prometheus_retention" {
  type    = string
  default = "30d"
}

# --- Alerting (secrets: TF_VAR_* from ~/.env.monitoring, never in tfvars) ----------------------

variable "discord_webhook_url" {
  type      = string
  sensitive = true
}

variable "smtp_host" {
  type = string
}

variable "smtp_port" {
  type    = number
  default = 587
}

variable "smtp_user" {
  type      = string
  sensitive = true
}

variable "smtp_password" {
  type      = string
  sensitive = true
}

variable "alert_email_from" {
  type = string
}

variable "alert_email_to" {
  type = string
}
