# Azure harness VM (ROS-67)

Terraform for one small Azure VM that runs Agent Canvas (OpenHands) behind Caddy and
oauth2-proxy, with Auth0 login. See
`docs/adr/2026-09-19-azure-agent-vm-for-harness-comparison.md` for the decision.

## Status

MVP scope. Roster is **not** deployed by this module yet: it is an Electron app
with no server mode, and headless Linux is a separate spike. The compose stack
has a place for it later.

## What gets created

- Resource group, VNet/subnet, NSG, static public IP, NIC
- Ubuntu 24.04 VM (default `Standard_B2s`), SSH key only
- 32 GB data disk mounted at `/srv/harness-data` (OpenHands state)
- Daily auto-shutdown schedule
- Monthly resource-group budget with 80% and 100% email alerts
- cloud-init that writes `/srv/harness/` (compose, Caddyfile, `.env`) and starts the stack
- Data disk layout: `canvas/` (Canvas state, uid 10001) and `projects/` (mounted at `/projects`)

NSG: 443 and 22 from `owner_ip_cidr` only; 80 from the internet (Let's Encrypt
HTTP-01 and redirect only).

## Usage

```bash
cd infra/azure
cp terraform.tfvars.example terraform.tfvars   # fill in
export TF_VAR_auth0_client_secret=...          # from the Auth0 app
terraform init
terraform plan
terraform apply
```

Then in Auth0, add `https://<public_ip>.nip.io/oauth2/callback` as an allowed
callback URL and `https://<public_ip>.nip.io` as an allowed logout URL.
Start a stopped VM with `az vm start -g rg-<vm_name> -n <vm_name>`.

One workspace per VM. For a second VM, use a new `vm_name` in its own state.

## Known trade-offs (MVP)

- **Secrets in custom data.** cloud-init writes the Auth0 client secret and
  cookie secret to `/srv/harness/.env`. Anyone who can read the VM's custom data
  can read them, and the state file holds them too. Move to Key Vault before
  sharing the VM.
- **Public IP.** Access is limited by NSG and Auth0, not a VPN. Update
  `owner_ip_cidr` if your IP changes.
- **Agent Canvas image.** `canvas_image` is pinned to `ghcr.io/openhands/agent-canvas:1.60.0`,
  taken from the OpenHands/OpenHands README (Option 2). Check it still pulls and
  that the UI loads at `/canvas` before relying on it.
- **No multi-sandbox mode.** Each conversation does not get its own container.
  That needs the host Docker socket, which is root-equivalent, so it is a
  deliberate follow-up.
- **Public-mode key.** The upstream VM guide uses `LOCAL_BACKEND_API_KEY` with
  `--public`. This stack uses Auth0 in front instead; the Canvas session key is
  not set yet. Decide whether to add it as a second factor.
- **Not yet tested against Azure.** `terraform validate` and cloud-init render
  checks only. No `plan` or `apply` has been run.
