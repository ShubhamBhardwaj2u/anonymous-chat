variable "subscription_id" {
  description = "Azure subscription ID (az account show --query id -o tsv)"
  type        = string
}

variable "name" {
  description = "Prefix for every resource"
  type        = string
  default     = "anonchat"
}

variable "location" {
  description = "Azure region. Pick one close to most users (centralindia, westeurope, eastus...)."
  type        = string
  default     = "centralindia"
}

variable "vm_size" {
  description = "B1s (1 vCPU/1GB) is free for 12 months on student/free accounts; B2s (2 vCPU/4GB) is comfortable with monitoring."
  type        = string
  default     = "Standard_B1s"
}

variable "os_disk_gb" {
  type    = number
  default = 30
}

variable "admin_username" {
  type    = string
  default = "azureuser"
}

variable "admin_ssh_public_key" {
  description = "YOUR personal SSH public key (for you to log in)"
  type        = string
}

variable "deploy_ssh_public_key" {
  description = "Separate SSH public key used only by GitHub Actions to deploy"
  type        = string
}

variable "ssh_allowed_cidrs" {
  description = "Who may SSH in. Your home IP /32 is best; GitHub Actions needs 0.0.0.0/0 unless you use a self-hosted runner."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "tags" {
  type = map(string)
  default = {
    app       = "anonymous-chat"
    managedBy = "terraform"
  }
}
