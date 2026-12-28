# Deploy Roster to k3s

The steps run in order. Commands in `code` run on your workstation or on the
k3s node. Nothing here pushes an image or creates a Secret for you; a person
runs each command with their own credentials.

The values you must supply are marked **[you]**. Keep them out of git.

## 0. What you need first

- **k3s** on the home box, with Traefik (k3s's default ingress) and ServiceLB.
- **cert-manager** installed in the cluster. The chart does not install it:

      helm repo add jetstack https://charts.jetstack.io && helm repo update
      helm install cert-manager jetstack/cert-manager -n cert-manager --create-namespace \
        --set crds.enabled=true

- A **ClusterIssuer** named `letsencrypt-prod` (the chart annotates the Ingress with
  that name). It uses the HTTP-01 challenge through Traefik:

      apiVersion: cert-manager.io/v1
      kind: ClusterIssuer
      metadata: {name: letsencrypt-prod}
      spec:
        acme:
          server: https://acme-v02.api.letsencrypt.org/directory
          email: [you]            # your address, for expiry notices
          privateKeySecretRef: {name: letsencrypt-prod-account}
          solvers: [{http01: {ingress: {class: traefik}}}]

- **DNS**: an A record for your host (for example `roster.example.com`) pointing at
  your home public IP. **[you]**
- **Router**: forward TCP **80** and **443** to the k3s node's LAN address. Give the
  node a DHCP reservation so the target does not move. cert-manager needs port 80.
- **Node firewall**: allow 80 and 443 from anywhere, and nothing else from the internet.
  The Roster service is ClusterIP; only the ingress is reachable.
- You accept that this exposes the sign-in page to the internet.
- **Auth0**: a Regular Web Application in your tenant. Set, exactly:
  - Allowed Callback URLs: `https://<host>/auth/callback`
  - Allowed Logout URLs: `https://<host>/`
  Record the **domain** (for example `x.eu.auth0.com`), the **client id**, and the
  **client secret**. **[you]**
- The **allow-list** of email addresses allowed to sign in. **[you]**

## 1. Build and push the image (run by a person)

Log in with a personal access token that has `write:packages` (and `read:packages`
while the package is private). Keep the token in an environment variable, not in a file
or in your shell history:

    read -rs GHCR_TOKEN && export GHCR_TOKEN
    echo "$GHCR_TOKEN" | docker login ghcr.io -u jwnwilson --password-stdin

Dry run first. It prints the command and does nothing:

    npm run image -- --dry-run
    # docker buildx build --platform linux/arm64,linux/amd64 -t ghcr.io/jwnwilson/roster:0.1.116 .

Build and push both arches:

    npm run image -- --push

The tag is the package version, so it must match `image.tag` in your values (step 4).
The first push creates a **private** package. Keep it private and use the `ghcr-pull`
Secret in step 3.

## 2. Namespace

    kubectl create namespace roster

## 3. Secrets (created by hand, never in git)

Use `read -rs` for each value so it stays out of your history. Each Secret below is one the chart reads; the names and keys are in `deploy/secrets/README.md`.

**Auth0 client secret**, key `client-secret`:

    read -rs AUTH0_CLIENT_SECRET && export AUTH0_CLIENT_SECRET
    kubectl -n roster create secret generic roster-auth0 \
      --from-literal=client-secret="$AUTH0_CLIENT_SECRET"

**Sealing key**, key `key`. It must be exactly 32 raw bytes. It seals Notion credentials
at rest. Back it up in a password manager before you continue: losing it loses those
credentials, and changing it breaks the values already sealed.

    openssl rand 32 > sealing.key
    kubectl -n roster create secret generic roster-sealing-key --from-file=key=./sealing.key
    # store sealing.key in your password manager, then:
    rm sealing.key

**Agent keys** (optional), one key per variable you have. Only the names in `agentKeys.variables` (default: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) are injected; any other key in this Secret is ignored:

    read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
    kubectl -n roster create secret generic roster-agent-keys \
      --from-literal=ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
    # add --from-literal=OPENAI_API_KEY=… and GEMINI_API_KEY=… if you have them

**Pull secret** for the private image, type `docker-registry`:

    kubectl -n roster create secret docker-registry ghcr-pull \
      --docker-server=ghcr.io --docker-username=jwnwilson \
      --docker-password="$GHCR_TOKEN"

Check that all four exist before you install:

    kubectl -n roster get secret roster-auth0 roster-sealing-key roster-agent-keys ghcr-pull

## 4. Values file (kept outside git)

Write `values-home.yaml` next to your shell, not in the repo. Every key below is a key the chart reads; `helm template` in step 5 rejects a wrong one.

    publicUrl: "https://roster.example.com"      # [you] the https origin
    image:
      repository: ghcr.io/jwnwilson/roster
      tag: "0.1.116"                              # must match step 1's tag
    imagePullSecrets:
      - ghcr-pull
    ingress:
      className: traefik
      host: roster.example.com                    # [you]
      tls:
        secretName: roster-tls                    # cert-manager writes this
      certManager:
        clusterIssuer: letsencrypt-prod
    auth:
      enabled: true
      domain: "x.eu.auth0.com"                    # [you]
      clientId: "…"                               # [you]
      clientSecret:
        existingSecret: roster-auth0
        key: client-secret
      allowedEmails:                              # [you] at least one
        - you@example.com
    sealingKey:
      existingSecret: roster-sealing-key
      key: key
    agentKeys:
      existingSecret: roster-agent-keys

## 5. Render, then install

Render first. A bad value or a missing allow-list fails here, before anything is deployed:

    helm template roster deploy/helm/roster -n roster -f values-home.yaml > /dev/null && echo "render ok"

Install or upgrade:

    helm upgrade --install roster deploy/helm/roster -n roster -f values-home.yaml
    kubectl -n roster rollout status deploy/roster

Confirm the certificate is issued (cert-manager creates it from the Ingress annotation; this can take a minute or two):

    kubectl -n roster get certificate roster-tls
    kubectl -n roster describe certificate roster-tls | tail -5

## 6. Check it works

From any machine outside your network:

    curl -s https://roster.example.com/api/version          # {"version":"0.1.116"}
    curl -s https://roster.example.com/api/session          # authenticated: false, auth: true, terminals: false
    curl -s -o /dev/null -w '%{http_code}\n' -X POST \
      -H 'content-type: application/json' -H 'origin: https://roster.example.com' \
      -d '{"args":[]}' https://roster.example.com/rpc/agents:list   # 401 with no session

Then open `https://roster.example.com` in a browser:

- You are sent to Auth0. Sign in with an allow-listed account. You land on the agents screen.
- An account not on the allow-list is refused with "not allowed to use Roster", and gets no session.
- The agent screen has **no Terminal tab** (terminals are off while sign-in is on).

## 7. Operate

- Logs: `kubectl -n roster logs deploy/roster -f`
- A restart signs everyone out (sessions are held in memory). This is expected.
- Data lives on the `roster` PersistentVolumeClaim. Back it up before any upgrade that
  changes data, for example with a copy out of the pod:
  `kubectl -n roster exec deploy/roster -- tar -C /data -cf - . > roster-data-$(date +%F).tar`
  The tar holds your roster database. Store it somewhere private; it is not encrypted.

## 8. Roll back, or remove

- Roll back to the previous release: `helm rollback roster -n roster`
- Remove the app but keep the data: `helm uninstall roster -n roster`. The PVC stays.
- Remove the data too (irreversible): `kubectl -n roster delete pvc roster`

## Notes

- The image is built for arm64 and amd64, so the same tag runs on the home box's
  arm64 CPU and on an amd64 node.
- Agent keys are read from the environment at run time and never written to the
  volume. Anyone with `kubectl exec` access to the pod can read them.
- The chart is verified by `helm lint` and `helm template` only until it has run on
  your cluster. The first install is the first real test of the Auth0 flow with your tenant.
