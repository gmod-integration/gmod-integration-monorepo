terraform {
  required_version = ">= 1.7"

  required_providers {
    proxmox = {
      source  = "bpg/proxmox"
      version = "~> 0.120.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

# Same access pattern as infra/proxmox: API token + SSH through the Cloudflare Access tunnel
#   cloudflared access tcp --hostname pve-colloc.linv.dev/ssh --url 127.0.0.1:2222
provider "proxmox" {
  endpoint  = var.proxmox_endpoint
  api_token = "${var.proxmox_api_token_id}=${var.proxmox_api_token}"
  insecure  = var.proxmox_insecure

  ssh {
    agent    = true
    username = "root"
    # keyctl on a container is a root@pam-only operation: the provider mints a root ticket over SSH.
    root_ticket = true

    node {
      name    = var.node_name
      address = var.ssh_host
      port    = var.ssh_port
    }
  }
}
