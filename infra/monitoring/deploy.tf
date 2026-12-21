locals {
  staging_dir = "/root/gmod-monitoring-deploy-${var.vm_id}"

  # The provider returns the token as "user@realm!name=secret" (or the bare secret).
  exporter_token_parts  = split("=", proxmox_user_token.exporter.value)
  exporter_token_secret = local.exporter_token_parts[length(local.exporter_token_parts) - 1]

  # Relative path in /opt/monitoring -> content.
  files = {
    "compose.yml"                                      = file("${path.module}/files/compose.yml")
    ".env"                                             = "PROMETHEUS_RETENTION=${var.prometheus_retention}\n"
    "blackbox/blackbox.yml"                            = file("${path.module}/files/blackbox/blackbox.yml")
    "grafana/provisioning/datasources/datasources.yml" = file("${path.module}/files/grafana/provisioning/datasources/datasources.yml")
    "grafana/provisioning/dashboards/dashboards.yml"   = file("${path.module}/files/grafana/provisioning/dashboards/dashboards.yml")
    "grafana/dashboards/gmod-overview.json" = replace(
      file("${path.module}/files/grafana/dashboards/gmod-overview.json"), "__PROD_VMID__", tostring(var.monitored_vm_id)
    )
    "prometheus/prometheus.yml" = templatefile("${path.module}/files/prometheus/prometheus.yml.tftpl", {
      probes       = var.probes
      pve_api_host = var.gateway
    })
    "prometheus/rules/gmod.yml" = templatefile("${path.module}/files/prometheus/rules/gmod.yml.tftpl", {
      prod_vm_id = var.monitored_vm_id
    })

    # Secrets: rendered here, pushed 0600 (pve.yml 0644) into the 0700 secrets/ directory.
    "secrets/alertmanager.yml" = templatefile("${path.module}/files/alertmanager.yml.tftpl", {
      smtp_host           = var.smtp_host
      smtp_port           = var.smtp_port
      smtp_user           = var.smtp_user
      smtp_password       = var.smtp_password
      email_from          = var.alert_email_from
      email_to            = var.alert_email_to
      discord_webhook_url = var.discord_webhook_url
    })
    "secrets/pve.yml" = yamlencode({
      default = {
        user        = proxmox_virtual_environment_user.exporter.user_id
        token_name  = proxmox_user_token.exporter.token_name
        token_value = local.exporter_token_secret
        verify_ssl  = false # the node's self-signed certificate, reached on vmbr1
      }
    })
    "secrets/grafana.env" = "GF_SECURITY_ADMIN_USER=admin\nGF_SECURITY_ADMIN_PASSWORD=${random_password.grafana_admin.result}\n"
  }

  bundle = jsonencode({ for path, content in local.files : path => base64encode(content) })
}

resource "terraform_data" "deploy" {
  # The exporter must be able to read the API as soon as the stack starts.
  depends_on = [proxmox_acl.exporter]

  triggers_replace = {
    container = proxmox_virtual_environment_container.monitoring.id
    bundle    = nonsensitive(sha256(local.bundle))
    setup     = filesha256("${path.module}/files/setup.sh")
  }

  connection {
    type  = "ssh"
    host  = var.ssh_host
    port  = var.ssh_port
    user  = "root"
    agent = true
  }

  provisioner "remote-exec" {
    inline = ["rm -rf ${local.staging_dir} && install -d -m 0700 ${local.staging_dir}"]
  }

  provisioner "file" {
    content     = local.bundle
    destination = "${local.staging_dir}/bundle.json"
  }

  provisioner "file" {
    source      = "${path.module}/files/setup.sh"
    destination = "${local.staging_dir}/setup.sh"
  }

  provisioner "remote-exec" {
    # The provisioner runs under a PTY: pct exec/push treat a terminal on stdout specially and the
    # child gets SIGHUP when it detaches (exit 129 halfway through the file loop). Run the script
    # in its own session with stdin/stdout/stderr off the terminal; pipefail keeps its exit status.
    inline = ["bash -c 'set -o pipefail; setsid -w bash ${local.staging_dir}/setup.sh ${var.vm_id} ${local.staging_dir} </dev/null 2>&1 | cat'"]
  }
}
