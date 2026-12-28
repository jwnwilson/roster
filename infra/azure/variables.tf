variable "vm_name" {
  description = "Name of the VM and prefix for its resources. Use one workspace per VM."
  type        = string
  default     = "harness-test"
}

variable "location" {
  description = "Azure region."
  type        = string
  default     = "uksouth"
}

variable "owner_ip_cidr" {
  description = "CIDR allowed to reach 443 and 22 on the VM (e.g. 203.0.113.7/32). Required; the VM is otherwise unreachable."
  type        = string

  validation {
    condition     = can(cidrhost(var.owner_ip_cidr, 0)) && var.owner_ip_cidr != "0.0.0.0/0"
    error_message = "owner_ip_cidr must be a valid CIDR and must not be 0.0.0.0/0."
  }
}

variable "admin_username" {
  description = "Linux admin user on the VM."
  type        = string
  default     = "azureuser"
}

variable "ssh_public_key" {
  description = "Contents of the SSH public key for admin_username."
  type        = string
}

variable "vm_size" {
  description = "VM size. B2s is the smallest that comfortably runs Docker plus two harnesses."
  type        = string
  default     = "Standard_B2s"
}

variable "data_disk_size_gb" {
  description = "Persistent data disk for harness state, mounted at /srv/harness."
  type        = number
  default     = 32
}

variable "shutdown_time" {
  description = "Daily auto-shutdown time, HHmm, in shutdown_timezone."
  type        = string
  default     = "2000"
}

variable "shutdown_timezone" {
  description = "Timezone for the auto-shutdown schedule (Azure timezone name)."
  type        = string
  default     = "GMT Standard Time"
}

variable "budget_amount" {
  description = "Monthly budget in account currency for the resource group."
  type        = number
  default     = 30
}

variable "budget_start_date" {
  description = "Budget start, first day of a month, RFC3339 (e.g. 2026-10-01T00:00:00Z). Must not be in the past for a new budget."
  type        = string
}

variable "budget_alert_emails" {
  description = "Addresses notified at 80% and 100% of budget."
  type        = list(string)
}

variable "canvas_image" {
  description = "Agent Canvas (OpenHands) container image. Pinned to the release documented in OpenHands/OpenHands README (Option 2, Docker sandbox)."
  type        = string
  default     = "ghcr.io/openhands/agent-canvas:1.60.0"
}

variable "auth0_domain" {
  description = "Auth0 tenant domain, e.g. example.eu.auth0.com. Supplied by the tenant owner."
  type        = string
  default     = "REPLACE_ME.auth0.com"
}

variable "auth0_client_id" {
  description = "Auth0 application client ID for the regular web app. Supplied by the tenant owner."
  type        = string
  default     = "REPLACE_ME"
}

variable "auth0_client_secret" {
  description = "Auth0 application client secret. Passed through cloud-init; see README for the known trade-off."
  type        = string
  sensitive   = true
  default     = "REPLACE_ME"
}

variable "allowed_emails" {
  description = "Login emails allowed through oauth2-proxy, in addition to the Auth0 tenant's own sign-up rules."
  type        = list(string)
}
