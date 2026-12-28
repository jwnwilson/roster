# Secrets for the Roster chart

These files are templates. Every value is a placeholder (`REPLACE_ME…`). Real
values never go in git: `.gitignore` ignores every `deploy/secrets/*.yaml` except
the `*.example.yaml` templates, and `*.key` files.

Apply a filled-in copy, then delete it:

    cp deploy/secrets/roster-auth0.example.yaml /tmp/roster-auth0.yaml   # edit it
    kubectl -n roster apply -f /tmp/roster-auth0.yaml
    rm /tmp/roster-auth0.yaml

Prefer `kubectl create secret … --from-file` for the sealing key and the pull
secret, so the value never sits in a YAML file at all (see the runbook).

## What the chart reads

| Secret | Key | Required | Read as |
|---|---|---|---|
| `roster-auth0` | `client-secret` | when `auth.enabled` | file `/run/secrets/auth0/client-secret` |
| `roster-sealing-key` | `key` | **always** (the pod won't start without it) | file `/run/secrets/sealing/key`; **exactly 32 bytes** |
| `roster-agent-keys` | the names in `agentKeys.variables` (default `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) | no | each named key injected as an environment variable; other keys ignored |
| `ghcr-pull` | `.dockerconfigjson` | only for a private image | `imagePullSecrets` on the pod |

The Secret names are set in the chart's `values.yaml` (`auth.clientSecret.existingSecret`,
`sealingKey.existingSecret`, `agentKeys.existingSecret`, `imagePullSecrets`); change them there
if you use other names.
