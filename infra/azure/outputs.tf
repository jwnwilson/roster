output "public_ip" {
  description = "Public IP of the VM. Only owner_ip_cidr can reach it."
  value       = azurerm_public_ip.vm.ip_address
}

output "app_url" {
  description = "Login URL. Auth0 must list {app_url}/oauth2/callback as an allowed callback."
  value       = "https://${azurerm_public_ip.vm.ip_address}.nip.io"
}

output "ssh_command" {
  value = "ssh ${var.admin_username}@${azurerm_public_ip.vm.ip_address}"
}
