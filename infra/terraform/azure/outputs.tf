output "public_ip" {
  description = "Point your DNS A record (and Cloudflare) at this"
  value       = azurerm_public_ip.this.ip_address
}

output "ssh" {
  value = "ssh ${var.admin_username}@${azurerm_public_ip.this.ip_address}"
}
