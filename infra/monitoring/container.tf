locals {
  container_ip = split("/", var.ipv4_address)[0]
}

resource "proxmox_virtual_environment_container" "monitoring" {
  node_name   = var.node_name
  vm_id       = var.vm_id
  description = "gmod-integration monitoring: Prometheus, Alertmanager, Grafana, blackbox and pve exporters. Managed by Terraform: infra/monitoring in the monorepo. Stack: /opt/monitoring (docker compose)."
  tags        = ["gmod-integration", "monitoring", "terraform"]

  unprivileged  = true
  started       = true
  start_on_boot = true

  operating_system {
    template_file_id = var.template_file_id
    type             = "ubuntu"
  }

  cpu {
    cores = var.cores
  }

  memory {
    dedicated = var.memory_mb
    swap      = 512
  }

  disk {
    datastore_id = var.datastore_id
    size         = var.rootfs_size_gb
  }

  network_interface {
    name   = "eth0"
    bridge = var.bridge
  }

  initialization {
    hostname = var.hostname
    ip_config {
      ipv4 {
        address = var.ipv4_address
        gateway = var.gateway
      }
    }
    dns {
      servers = var.dns_servers
    }
    dynamic "user_account" {
      for_each = length(var.ssh_public_keys) > 0 ? [1] : []
      content {
        keys = var.ssh_public_keys
      }
    }
  }

  # Docker in an unprivileged LXC, same as the production container.
  features {
    nesting = true
    keyctl  = true
  }

  lifecycle {
    precondition {
      condition     = var.vm_id != var.monitored_vm_id
      error_message = "vm_id must not be the monitored production container."
    }
  }
}

# Read-only Proxmox account for prometheus-pve-exporter (no write permission anywhere).
resource "proxmox_virtual_environment_user" "exporter" {
  user_id = "gmod-monitoring@pve"
  comment = "prometheus-pve-exporter (Terraform: infra/monitoring). Read-only."
  enabled = true
}

resource "proxmox_acl" "exporter" {
  user_id   = proxmox_virtual_environment_user.exporter.user_id
  path      = "/"
  propagate = true
  role_id   = "PVEAuditor"
}

resource "proxmox_user_token" "exporter" {
  user_id               = proxmox_virtual_environment_user.exporter.user_id
  token_name            = "pve-exporter"
  comment               = "prometheus-pve-exporter on CT ${var.vm_id}"
  privileges_separation = false
}

resource "random_password" "grafana_admin" {
  length  = 32
  special = false
}
