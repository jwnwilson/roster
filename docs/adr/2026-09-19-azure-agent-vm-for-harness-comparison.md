# Run agent harnesses on an Azure VM, public IP and Auth0, for comparison

## Status

Proposed (ROS-67)

## Context

We want to compare Roster with OpenHands by running both on a cloud VM that
also serves as a sandbox where each harness can run and validate changes. The
VM is provisioned from infrastructure as code. The first user is the owner, and
the goal is a small, cheap instance for testing, not a multi-tenant service.

Constraints that shape the decision:

- Roster is an Electron desktop app with no server mode. It can only run on a
  Linux VM headlessly (Xvfb or a web view), which is a spike, not a given.
- OpenHands is a server app run through Docker and fits a Linux VM directly.
- Azure is the first cloud. AWS and GCP are deferred and should share the same
  variable contract when added.
- No VPN for the MVP. Access is gated by Auth0 login.
- The Auth0 tenant and app registration are owned by the user, who supplies
  the client ID, domain and callback URLs.
- Budget is small. The VM must auto-shut down outside working hours, and an
  Azure budget alert is required.
- Related but separate work exists in `docs/cloud-agents` (agents running in a
  container as a second mode) and `docs/kubernetes-deployment`. This ADR does
  not depend on either.

## Options considered

1. **Single small Linux VM, Docker, Caddy with Auth0 in front, public IP with NSG
   limited to the owner's IP.** Simple, cheap, one Terraform module. Trade-off:
   the public IP is exposed to the internet, so the NSG allow-list and Auth0 are
   the only protection.
2. **Private VM behind a VPN gateway (WireGuard).** Stronger network isolation.
   Trade-off: an extra gateway to run and pay for, and the user asked to defer
   this.
3. **Azure Container Apps or AKS per harness.** Scales and isolates well.
   Trade-off: more moving parts and cost than a test VM justifies, and Roster
   still needs a desktop-style Linux runtime.

## Decision

Use option 1 for the MVP:

- One Azure VM (small B-series size), Ubuntu LTS, provisioned by Terraform in
  `infra/azure/`. Users are declared as a map so more VMs can be added with
  `for_each` later.
- A persistent managed data disk for harness state.
- NSG allows 443 only from the owner's IP. SSH is restricted the same way or
  replaced by `az ssh`.
- Caddy terminates TLS and enforces Auth0 OIDC (via oauth2-proxy) in front of
  both harnesses. Each harness binds to localhost only, so the Auth0 check
  cannot be bypassed.
- OpenHands runs in Docker, which also provides the per-session sandbox.
- Roster runs headless on Linux under Xvfb with a web view. Shipping this is
  gated by a spike; if it is impractical, the VM ships OpenHands only and Roster
  moves to a follow-up.
- Auto-shutdown schedule and an Azure budget alert are part of the Terraform.
- Commands: `make plan|apply|destroy CLOUD=azure USER=<name>`.

## Consequences

- Cheap and quick to stand up, and a single module to review.
- The VM is internet-reachable, so the NSG allow-list must be kept current when
  the owner's IP changes, and Auth0 must be configured before the VM is exposed.
- Adding a VPN later means changing the network module, not the harness setup.
- Roster-on-Linux is an open risk and is tracked as its own spike.
