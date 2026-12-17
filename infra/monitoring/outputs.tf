output "grafana_url" {
  description = "Grafana inside vmbr1. From your machine: the SSH tunnel below, then http://localhost:3000"
  value       = "http://${local.container_ip}:3000"
}

output "grafana_ssh_tunnel" {
  description = "Port-forward Grafana (3000), Prometheus (9090) and Alertmanager (9093) through pve-colloc."
  value       = "ssh -N -L 3000:${local.container_ip}:3000 -L 9090:${local.container_ip}:9090 -L 9093:${local.container_ip}:9093 clf:pve-colloc"
}

output "grafana_admin_password" {
  description = "terraform output -raw grafana_admin_password"
  value       = random_password.grafana_admin.result
  sensitive   = true
}
