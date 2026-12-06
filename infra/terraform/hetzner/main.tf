# Same server, different cloud. The cheapest reliable option once student credits run out
# (CX22: 2 vCPU / 4 GB / 40 GB for about €4-5/month). Uses the SAME cloud-init.
terraform {
  required_version = ">= 1.6"
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.50"
    }
  }
}

variable "hcloud_token" {
  type      = string
  sensitive = true
}
variable "name" {
  type    = string
  default = "anonchat"
}
variable "server_type" {
  type    = string
  default = "cx22"
}
variable "location" {
  type    = string
  default = "nbg1"
}
variable "admin_ssh_public_key" { type = string }
variable "deploy_ssh_public_key" { type = string }
variable "ssh_allowed_cidrs" {
  type    = list(string)
  default = ["0.0.0.0/0", "::/0"]
}

provider "hcloud" {
  token = var.hcloud_token
}

resource "hcloud_ssh_key" "admin" {
  name       = "${var.name}-admin"
  public_key = var.admin_ssh_public_key
}

resource "hcloud_firewall" "this" {
  name = "${var.name}-fw"
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "22"
    source_ips = var.ssh_allowed_cidrs
  }
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "80"
    source_ips = ["0.0.0.0/0", "::/0"]
  }
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "443"
    source_ips = ["0.0.0.0/0", "::/0"]
  }
  rule {
    direction  = "in"
    protocol   = "udp"
    port       = "443"
    source_ips = ["0.0.0.0/0", "::/0"]
  }
}

resource "hcloud_server" "this" {
  name         = "${var.name}-vm"
  server_type  = var.server_type
  image        = "ubuntu-24.04"
  location     = var.location
  ssh_keys     = [hcloud_ssh_key.admin.id]
  firewall_ids = [hcloud_firewall.this.id]
  user_data = templatefile("${path.module}/../../cloud-init.yaml.tftpl", {
    deploy_ssh_public_key = var.deploy_ssh_public_key
    create_admin_user     = true # root login gets disabled, so create a sudo user
    admin_username        = "ops"
    admin_ssh_public_key  = var.admin_ssh_public_key
  })
  lifecycle {
    ignore_changes = [user_data]
  }
}

output "public_ip" {
  value = hcloud_server.this.ipv4_address
}
output "ssh" {
  value = "ssh ops@${hcloud_server.this.ipv4_address}"
}
