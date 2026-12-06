terraform {
  required_version = ">= 1.6"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
  # State is local by default. When a second person joins, move it to an
  # Azure Storage backend (see docs/RUNBOOK.md, "Terraform state").
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
}
