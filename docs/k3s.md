# Independent application certificates

Start with the [Base cluster and cert-manager preparation](../README.md#install-certificate-management), or an equivalent supplied cluster. Keep explicit cluster access selected. This procedure owns issuance and renewal; application packages supply hostname and TLS Secret bindings.

## Prepare DNS-01 issuance

Choose the section for the hosted DNS zone: [deSEC](#desec) or [united-domains](#united-domains). Both use unmodified upstream cert-manager webhooks and need outbound HTTPS/DNS, not public HTTP-01 ingress. Certificate issuance stays independent of application releases.

### deSEC

Start with cert-manager installed, explicit cluster access (`KUBECONFIG`, `KUBE_CONTEXT`), Helm, kubectl and a supplied `DESEC_TOKEN` environment variable authorized for the existing zone. Keep tracing off. Inspect the existing zone and RRsets through deSEC before selecting unused certificate names; never recreate a zone or change delegation/DNSSEC. In the disposable ACME environment, select the supplied token with `export DESEC_TOKEN="$DESEC_FKE_SYSTEMS_ROOT"`.

Select the authorized service suffix and ACME server once. Keep caller-supplied values; for a disposable exercise use staging and [client-scoped trust](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/README.md#prepare-test-client-trust):

```bash
export DNS_SUFFIX=lab.example.org
export ACME_SERVER=https://acme-v02.api.letsencrypt.org/directory
# Disposable tests instead:
# export ACME_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory
: "${DESEC_TOKEN:?Supply the authorized deSEC token in the environment}"
helm install desec-webhook oci://ghcr.io/pr0ton11/helm/cert-manager-desec-webhook \
  --version 0.1.7 --namespace cert-manager --kube-context "$KUBE_CONTEXT" \
  --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n cert-manager create secret generic desec-token \
  --from-file=token=<(printf %s "$DESEC_TOKEN")
kubectl --context "$KUBE_CONTEXT" create -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-dns01
spec:
  acme:
    server: $ACME_SERVER
    privateKeySecretRef:
      name: letsencrypt-dns01-account
    solvers:
      - selector:
          dnsZones: ["$DNS_SUFFIX"]
        dns01:
          webhook:
            groupName: acme.pr0ton11.github.com
            solverName: desec
            config:
              apiKeySecretRef:
                name: desec-token
                key: token
EOF
kubectl --context "$KUBE_CONTEXT" wait clusterissuer/letsencrypt-dns01 \
  --for=condition=Ready --timeout=2m
```

The [maintained upstream integration](https://github.com/pr0ton11/cert-manager-desec-webhook/tree/v0.1.7) owns challenge presentation, retries and cleanup. The chart grants access to the named credential Secret. The selector limits challenge selection, not the token's provider permissions. Keep other TXT values intact and use distinct run-owned names for tests.

Continue at [Prepare an application certificate](#prepare-an-application-certificate). Registration Ready is not DNS-01 success; the first Certificate exercises the provider. On resumption inspect `helm list -n cert-manager --kube-context "$KUBE_CONTEXT"` and `kubectl get clusterissuer letsencrypt-dns01 --context "$KUBE_CONTEXT" -o yaml`; do not recreate the webhook or change the issuer's CA to retry a failure. Retain the selected issuer configuration and independent token custody. Runtime Secret deletion belongs after challenge cleanup.

### united-domains

Run this once in the workstation's Bash shell for a cluster with cert-manager already installed. An equivalent Kubernetes cluster can use this section without repeating Base provisioning. Supply `KUBE_CONTEXT`, Helm, kubectl, jq, curl, dig and OpenSSL 3, cluster-admin access, and the united-domains API key as `UNITED_DOMAINS_DNS` in the environment. Keep shell tracing off. The key must permit the selected DNS records; do not change its permissions here.

This path uses the unmodified upstream [fabmade webhook](https://github.com/fabmade/cert-manager-webhook-ionos/tree/cert-manager-webhook-ionos-1.3.1) with united-domains' compatible DNS API. Its chart grants the webhook cluster-wide Secret read access. Install it only in a cluster where that grant is approved. DNS-01 needs outbound HTTPS and DNS, not public inbound port 80 or 443. Application admission remains a separate firewall/ingress decision.

Choose the hosted zone, the authorized service suffix within it and the ACME server once. If a calling walkthrough already supplies these values, keep them instead of the examples below. For a test use Let's Encrypt staging and [client-scoped trust](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/README.md#prepare-test-client-trust); never disable certificate or hostname verification. Keep an existing issuer's choices when resuming.

```bash
export DNS_ZONE=example.org
export DNS_SUFFIX=lab.example.org
export ACME_SERVER=https://acme-v02.api.letsencrypt.org/directory
# For a disposable test instead:
# export ACME_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory
DNS_API=https://dnsapi.united-domains.de/dns/v1
: "${UNITED_DOMAINS_DNS:?Supply the united-domains API key in the environment}"
ZONE_ID=$(printf 'header = "X-API-Key: %s"\n' "$UNITED_DOMAINS_DNS" |
  curl --config - --fail --silent --show-error "$DNS_API/zones" |
  jq -er --arg zone "$DNS_ZONE" '.[] | select(.name == $zone) | .id')
printf 'header = "X-API-Key: %s"\n' "$UNITED_DOMAINS_DNS" |
  curl --config - --fail --silent --show-error "$DNS_API/zones/$ZONE_ID" |
  jq '.records[] | {id,name,type,content}'
dig "$DNS_ZONE" NS +short
```

Inspect the existing records and delegation. The service names must be hosted in this zone, not beneath a delegation to another provider. Preserve unrelated records. The upstream solver's cleanup selects TXT records by name, not challenge value: use exclusive `_acme-challenge` names without unrelated TXT values or concurrent issuers. Do not request wildcard and apex certificates sharing a challenge name concurrently. If that exclusivity cannot be provided, this upstream path is unsuitable.

For a new issuer, install the upstream chart and copy the two components of the supplied `prefix.secret` key directly into a runtime Secret. No credential appears in command arguments or source:

```bash
helm install cert-manager-webhook-ionos cert-manager-webhook-ionos \
  --repo https://fabmade.github.io/cert-manager-webhook-ionos --version 1.3.1 \
  --kube-context "$KUBE_CONTEXT" --namespace cert-manager \
  --set-string image.tag=1.3.1@sha256:66d80f09fd8e922829fe0abed6c46dc4c40e718fd0286aa9fa403ce48a7a5217 \
  --wait=legacy --timeout 5m
kubectl --context "$KUBE_CONTEXT" -n cert-manager create secret generic ionos-secret \
  --from-file=IONOS_PUBLIC_PREFIX=<(printf %s "${UNITED_DOMAINS_DNS%%.*}") \
  --from-file=IONOS_SECRET=<(printf %s "${UNITED_DOMAINS_DNS#*.}")
kubectl --context "$KUBE_CONTEXT" create -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-dns01
spec:
  acme:
    server: $ACME_SERVER
    privateKeySecretRef:
      name: letsencrypt-dns01-account
    solvers:
      - selector:
          dnsZones: ["$DNS_SUFFIX"]
        dns01:
          webhook:
            groupName: acme.fabmade.de
            solverName: ionos
            config:
              apiUrl: https://dnsapi.united-domains.de/dns/v1
              zoneName: $DNS_ZONE
              publicKeySecretRef:
                name: ionos-secret
                key: IONOS_PUBLIC_PREFIX
              secretKeySecretRef:
                name: ionos-secret
                key: IONOS_SECRET
EOF
kubectl --context "$KUBE_CONTEXT" wait clusterissuer/letsencrypt-dns01 \
  --for=condition=Ready --timeout=2m
```

Issuer Ready confirms ACME registration, not DNS validation. The first application certificate exercises the provider. Retain the selected issuer configuration with the installation's ordinary configuration and keep the original credential independently available. `ionos-secret` is only a runtime copy. Do not install another webhook or regenerate an account when resuming.

For an existing cluster, inspect the retained configuration instead:

```bash
helm --kube-context "$KUBE_CONTEXT" -n cert-manager list
kubectl --context "$KUBE_CONTEXT" get clusterissuer letsencrypt-dns01 -o yaml
kubectl --context "$KUBE_CONTEXT" -n cert-manager get deployment cert-manager-webhook-ionos
```

For deliberate changes, edit the existing ClusterIssuer with `kubectl edit clusterissuer letsencrypt-dns01 --context "$KUBE_CONTEXT"`. Changing its server is a CA/account change, not application configuration. Keep production and staging choices distinct; do not change an issuer merely to retry a failed challenge.

## Prepare an application certificate

Start in the calling package's workstation shell after its namespace and connection declaration exist. The package supplies `KUBE_CONTEXT`, `NS`, `TLS_HOST` and `TLS_SECRET`. The cluster's `letsencrypt-dns01` issuer must already be prepared above. Use the same handoff on an independent recovery target; never copy a predecessor's Secret.

Before first issuance, inspect the challenge name at the authoritative DNS servers. Require no unrelated TXT value or competing issuance for this name:

```bash
CERT_DNS_ZONE=$(dig "$TLS_HOST" SOA +noall +answer +authority | awk '$4 == "SOA" {print $1; exit}')
test -n "$CERT_DNS_ZONE"
for server in $(dig +short "$CERT_DNS_ZONE" NS); do
  dig @"$server" "_acme-challenge.$TLS_HOST" TXT +norecurse +noall +comments +answer
done
kubectl --context "$KUBE_CONTEXT" -n "$NS" create -f - <<EOF
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: $TLS_SECRET
spec:
  secretName: $TLS_SECRET
  dnsNames: ["$TLS_HOST"]
  issuerRef:
    name: letsencrypt-dns01
    kind: ClusterIssuer
EOF
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "certificate/$TLS_SECRET" \
  --for=condition=Ready --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' |
  openssl base64 -d -A | openssl x509 -noout -subject -issuer -dates -ext subjectAltName
```

Require the selected hostname in the certificate. Return to the package's installation step with the ready TLS Secret. Application DNS must reach the intended ingress for useful HTTPS access, but its A/AAAA route is not required for DNS-01 validation. The Certificate has no application Helm ownership; removing or stopping the application does not remove or suspend renewal.

On resumption, inspect the existing Certificate and Secret instead of recreating them. On failure, inspect `kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificate,certificaterequest,order,challenge` and `kubectl --context "$KUBE_CONTEXT" -n "$NS" describe challenge`. Correct the reported provider, credential, DNS or propagation problem, then repeat the wait. Do not switch solver, copy a certificate or bypass TLS verification.

For an independently supplied certificate, skip issuer and Certificate creation. Use the calling package's `kubectl create secret tls` command with a chain covering `TLS_HOST` and its matching key. Its existing supplier remains responsible for renewal of that same Secret; there is no application mode switch.

## Check renewal and endpoint adoption

cert-manager schedules renewal. To deliberately exercise it, use [cmctl](https://cert-manager.io/docs/reference/cmctl/) from the workstation with the same application variables and validating client trust. Record the current leaf serial in the shell, then request renewal:

```bash
OLD_SERIAL=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' | openssl base64 -d -A | openssl x509 -noout -serial)
cmctl renew "$TLS_SECRET" --context "$KUBE_CONTEXT" --namespace "$NS"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificate "$TLS_SECRET" -w
```

Stop the watch with Ctrl-c after the new issuance completes. An already-Ready condition alone can still describe the old certificate. Compare the new Secret and the leaf actually served on a fresh HTTPS connection:

```bash
NEW_SERIAL=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' | openssl base64 -d -A | openssl x509 -noout -serial)
test "$NEW_SERIAL" != "$OLD_SERIAL"
openssl s_client -connect "$TLS_HOST:443" -servername "$TLS_HOST" \
  -verify_hostname "$TLS_HOST" -verify_return_error -CAfile "$CLIENT_CA_BUNDLE" </dev/null |
  openssl x509 -noout -serial -dates
```

Supply `CLIENT_CA_BUNDLE` as the client's complete public or test CA bundle. Require successful chain/hostname verification and the endpoint serial matching `NEW_SERIAL`, then repeat useful HTTPS acceptance. Traefik adopts the ingress Secrets without application restarts, including Restic's native authenticated backend. Do not force a restart to make this check pass. A deliberately stopped application must remain stopped; check its current runtime intent and owned Pods during renewal, then test useful service after an explicit ordinary start.

Confirm challenge cleanup at every authoritative server:

```bash
CERT_DNS_ZONE=$(dig "$TLS_HOST" SOA +noall +answer +authority | awk '$4 == "SOA" {print $1; exit}')
test -n "$CERT_DNS_ZONE"
for server in $(dig +short "$CERT_DNS_ZONE" NS); do
  dig @"$server" "_acme-challenge.$TLS_HOST" TXT +norecurse +noall +comments +answer
done
kubectl --context "$KUBE_CONTEXT" -n "$NS" get challenges
```

Require authoritative answers with no run-owned TXT value and no pending challenge. Keep the webhook and credentials available until cert-manager finishes cleanup. Before disposing of a test cluster, delete its Certificates, allow any active challenges to finalize and verify DNS absence before removing addresses. Inspect and remove only confirmed run-owned leftover record IDs through the DNS provider if cleanup failed; never delete a whole zone or unrelated TXT values.
