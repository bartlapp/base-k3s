# Common single-node K3s procedure

Use this after [Hetzner provisioning](hetzner.md#continue-with-k3s) or [Proxmox provisioning](proxmox.md), not instead of provider preparation. It installs the same single-node K3s profile on Debian 13 amd64: Traefik preserving client source addresses, node-local storage, the bundled NetworkPolicy controller and cert-manager. It does not provide HA, replicated storage, application backups or a provider-independent qualification guarantee.

## Install K3s

### Check the provider handoff

Start after the provider handoff with the VM's observed IPv4 API endpoint and retained `ssh.config`. The SSH account is root or an administrator with passwordless sudo; networking, capacity and guest egress have been checked in the provider procedure.

Enter cluster scope, not provider `base/` scope:

```bash
cd "$WORK_DIR/clusters/$CLUSTER_ID"
```

At the next prompt, derive the API address from the installation record:

```bash
set -euo pipefail
umask 077
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")
HOST=${API_ENDPOINT#https://}
HOST=${HOST%:6443}
```

The K3s Pod range `10.42.0.0/16` and Service range `10.43.0.0/16` must not overlap the site's networks. For first provisioning, retain this recipe's selected version and profile before bootstrap; existing conflicting selections block creation rather than being silently overwritten:

```bash
export K3S_VERSION='v1.36.5+k3s1'
yq -e '.clusters[strenv(CLUSTER_ID)].configuration |
  (.version == null or .version == strenv(K3S_VERSION)) and
  (.clusterCIDR == null or .clusterCIDR == "10.42.0.0/16") and
  (.serviceCIDR == null or .serviceCIDR == "10.43.0.0/16") and
  (.disable == null or .disable == [])' "$VALUES" >/dev/null
yq -i '.clusters[strenv(CLUSTER_ID)].configuration |=
  (.version = strenv(K3S_VERSION) | .clusterCIDR = "10.42.0.0/16" |
   .serviceCIDR = "10.43.0.0/16")' "$VALUES"
```

### Bootstrap the VM

Run this block on the workstation for a VM without K3s. SSH runs it as root, using the existing administrator's sudo access where needed. K3s reads the Traefik configuration during bootstrap to preserve client source addresses. The installer retains the verified guest hostname as its explicit Kubernetes node name; later hostname changes must not silently change that node identity.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  "if [ \"\$(id -u)\" -eq 0 ]; then exec env API_IPV4='$HOST' K3S_VERSION='$K3S_VERSION' bash -s; else exec sudo -n env API_IPV4='$HOST' K3S_VERSION='$K3S_VERSION' bash -s; fi" <<'REMOTE'
set -euo pipefail
umask 077
apt-get update
apt-get install -y ca-certificates curl openssl
install -d -m 0700 /root/k3s-downloads
cd /root/k3s-downloads
curl -fL --proto '=https' --tlsv1.2 -o k3s-install.sh \
  https://raw.githubusercontent.com/k3s-io/k3s/3dd98cc58ec34991e7e59b93663eee2e26fc1f65/install.sh
sha256sum --check <<'SHA256'
46177d4c99440b4c0311b67233823a8e8a2fc09693f6c89af1a7161e152fbfad  k3s-install.sh
SHA256
install -d -m 0755 /var/lib/rancher/k3s/server/manifests
cat > /var/lib/rancher/k3s/server/manifests/traefik-config.yaml <<'YAML'
apiVersion: helm.cattle.io/v1
kind: HelmChartConfig
metadata:
  name: traefik
  namespace: kube-system
spec:
  valuesContent: |-
    service:
      spec:
        externalTrafficPolicy: Local
YAML
INSTALL_K3S_VERSION="$K3S_VERSION" sh ./k3s-install.sh server \
  --node-name "$(hostname -s)" --write-kubeconfig-mode=600 --tls-san "$API_IPV4" \
  --cluster-cidr 10.42.0.0/16 --service-cidr 10.43.0.0/16
systemctl status k3s --no-pager
REMOTE
```

Require K3s to be active. The block returns to the workstation automatically. On failure, inspect the existing service and journal through the retained SSH account; do not replay bootstrap over a partial installation.

## Enable workstation access

On the workstation, retrieve the new cluster's first-access kubeconfig. It grants cluster-admin access; keep it private. For a two-store installation this is a temporary bootstrap input, retained only until encrypted native exec access below works; the standalone supplied-kubeconfig path can retain it independently. Never write secret-bearing configuration into the generated terminal `KUBECONFIG`. The file becomes usable only after configuration succeeds:

```bash
yq -e '.clusters[strenv(CLUSTER_ID)].kubeconfig | select(.profile == null) | select(.access == null)' "$VALUES" >/dev/null
RETAINED_KUBECONFIG="$CLUSTER_WORK_DIR/kubeconfig"
mkdir -p "$(dirname "$RETAINED_KUBECONFIG")"
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then cat /etc/rancher/k3s/k3s.yaml; else sudo -n cat /etc/rancher/k3s/k3s.yaml; fi' > "$RETAINED_KUBECONFIG.new"
KUBECONFIG="$RETAINED_KUBECONFIG.new" kubectl config set-cluster default --server="$API_ENDPOINT"
KUBECONFIG="$RETAINED_KUBECONFIG.new" kubectl config rename-context default "$KUBE_CONTEXT"
mv "$RETAINED_KUBECONFIG.new" "$RETAINED_KUBECONFIG"
export KUBECONFIG="$RETAINED_KUBECONFIG"
kubectl --kubeconfig "$RETAINED_KUBECONFIG" --context "$KUBE_CONTEXT" get --raw='/readyz'
```

The export selects this new cluster's first-access file for the following bootstrap sections in the same shell and prepared cluster directory, even if the installation's generated public-profile config contains only older clusters. If direnv reloads before you finish bootstrap, repeat `export KUBECONFIG="$RETAINED_KUBECONFIG"` before continuing.

For a two-store installation, first preserve the target across the README's installation-root detour:

```bash
ACCESS_CLUSTER_DIRECTORY="$WORK_DIR/clusters/$CLUSTER_ID"
```

Now complete [Retain first or existing native access](../README.md#retain-first-or-existing-native-access): it records inline public access in YAML, stores the issued ExecCredential in the selected encrypted sibling store, checks useful access and removes the unneeded bootstrap file. It does not rotate credentials. Standalone supplied-file operation may skip this step and keep using the explicit native file without pass. After the two-store step, return to the preserved cluster directory; root activation has cleared `CLUSTER_ID`:

```bash
cd "$ACCESS_CLUSTER_DIRECTORY"
```

Continue at the next prompt with the profile-mode `KUBECONFIG` and reloaded cluster metadata, then install certificate management below.

## Install certificate management

Install cert-manager and its CRDs. This step requires neither DNS credentials nor public HTTP-01 access. Applications consume TLS Secrets; certificate issuance and renewal are separate cluster preparation.

```bash
helm install cert-manager oci://quay.io/jetstack/charts/cert-manager --kube-context "$KUBE_CONTEXT" \
  --version v1.21.3 --namespace cert-manager --create-namespace \
  --set crds.enabled=true --wait=legacy --timeout 5m
```

## Verify the base

On the workstation:

```bash
kubectl --context "$KUBE_CONTEXT" wait node --all --for=condition=Ready --timeout=180s
for deployment in coredns local-path-provisioner traefik; do
  kubectl --context "$KUBE_CONTEXT" -n kube-system rollout status "deployment/$deployment" --timeout=300s
done
for deployment in cert-manager cert-manager-webhook cert-manager-cainjector; do
  kubectl --context "$KUBE_CONTEXT" -n cert-manager rollout status "deployment/$deployment" --timeout=300s
done
kubectl --context "$KUBE_CONTEXT" -n kube-system wait service/traefik \
  --for=jsonpath='{.spec.externalTrafficPolicy}'=Local --timeout=5m
kubectl --context "$KUBE_CONTEXT" get storageclass,ingressclass
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'if [ "$(id -u)" -eq 0 ]; then iptables -S KUBE-ROUTER-FORWARD; else sudo -n iptables -S KUBE-ROUTER-FORWARD; fi'
kubectl --context "$KUBE_CONTEXT" get nodes -o wide
kubectl --context "$KUBE_CONTEXT" version
helm version --short
helm --kube-context "$KUBE_CONTEXT" list --all-namespaces
export KUBE_SYSTEM_UID
KUBE_SYSTEM_UID=$(kubectl --context "$KUBE_CONTEXT" get namespace kube-system -o jsonpath='{.metadata.uid}')
test -n "$KUBE_SYSTEM_UID"
yq -i '.clusters[strenv(CLUSTER_ID)].observed.kubeSystemUid = strenv(KUBE_SYSTEM_UID)' "$VALUES"
```

Require a Ready node, six available deployments, default `local-path` storage and Traefik ingress with `externalTrafficPolicy: Local`. Application allowlists still own admission; their acceptance checks verify allowed and denied requests through the actual route. Check that the reported internal node IPv4 belongs to the intended node network and that the workstation reaches the recorded API endpoint. Provider firewall/routing verification remains in the selected provider procedure. The policy-rule check establishes controller setup, not application traffic isolation. Storage is node-local, not replicated.

After a guest reboot, readiness can precede container recovery. Check actual application access and persistent data before treating the service as recovered.

### Retain access and continue

Creation is complete. In a fresh Bash shell, follow [Work with an existing cluster](../README.md#work-with-an-existing-cluster) to check that retained access works without the creation shell's exported targets. Stop here for a base-only installation.

For a selected application, hand over the actual cluster directory and shared `installation.yaml`; enter cluster scope, not `base/`, before following its README, for example [Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md). Prepare certificates separately below, or supply existing TLS Secrets. Packages own their Secret bindings, credentials and backups.

## Prepare DNS-01 issuance

Choose the section for the hosted DNS zone: [deSEC](#desec) or [united-domains](#united-domains). Both use unmodified upstream cert-manager webhooks and need outbound HTTPS/DNS, not public HTTP-01 ingress. Certificate issuance stays independent of application releases. Before either provider's first runtime installation in a two-store installation, complete [Retain the supplied DNS credential](#retain-the-supplied-dns-credential) below. Standalone operation may instead keep the supplied environment input independently, without a pass store.

### Retain the supplied DNS credential

Start with the already authorized DNS API value in its provider environment variable, tracing disabled, and the installation's approved encrypted store selected through the [operating-identity procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#select-the-operating-identity). Do not obtain a new token, initialize recipients or expand provider permissions here. Choose one starting condition.

If the token already has a canonical provider credential reference (for example the registered deSEC provider), select that existing provider and compare its retained bytes. Do not copy it to a cluster entry or `protectedInputs`:

```bash
set +x
set -euo pipefail
export DNS_PROVIDER_ENTRY=desec
export DNS_CREDENTIAL_ENVIRONMENT=DESEC_TOKEN
STORE=$(yq -er '.credentials.passStore' "$VALUES")
test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/$STORE"
DNS_PASS_ENTRY=$(yq -er '.providers[strenv(DNS_PROVIDER_ENTRY)].credentials.passEntry' "$VALUES")
pass show "$DNS_PASS_ENTRY" | cmp -s <(printf %s "${!DNS_CREDENTIAL_ENVIRONMENT}") -
```

After a successful comparison, continue directly with the selected provider section, skipping new-input registration below. On resumption use that same canonical reference.

For an input without a provider credential owner (such as the supplied united-domains key), choose its source variable and an unused explicit input/entry name once. Inspect `.providers` and `.protectedInputs` first; reuse their responsible retrieval procedure if this input is already bound:

```bash
set +x
set -euo pipefail
export DNS_CREDENTIAL_ENVIRONMENT=UNITED_DOMAINS_DNS  # DESEC_TOKEN for deSEC
export DNS_INPUT_ID="$CLUSTER_ID-dns-api"
export DNS_PASS_ENTRY="clusters/$CLUSTER_ID/dns-api"
case "$DNS_CREDENTIAL_ENVIRONMENT" in DESEC_TOKEN|UNITED_DOMAINS_DNS) ;; *) exit 1 ;; esac
test -n "${!DNS_CREDENTIAL_ENVIRONMENT}"
yq -e '.protectedInputs[strenv(DNS_INPUT_ID)] == null' "$VALUES" >/dev/null
yq -i '.protectedInputs[strenv(DNS_INPUT_ID)] = {
  "owner":{"kind":"cluster","id":strenv(CLUSTER_ID)},
  "purpose":"DNS01 API credential",
  "credential":{"passEntry":strenv(DNS_PASS_ENTRY)},
  "destination":{"environment":strenv(DNS_CREDENTIAL_ENVIRONMENT)}
}' "$VALUES"
```

Validate the record with the [matching schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record), then retain and compare bytes through native pipes. Verify the store's existing recipients against the approved access grant first. The comparison never prints the secret and refuses differing existing content:

```bash
STORE=$(yq -er '.credentials.passStore' "$VALUES")
test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/$STORE"
DNS_PASS_ENTRY=$(yq -er '.protectedInputs[strenv(DNS_INPUT_ID)].credential.passEntry' "$VALUES")
if [ -e "$PASSWORD_STORE_DIR/$DNS_PASS_ENTRY.gpg" ]; then
  pass show "$DNS_PASS_ENTRY" | cmp -s <(printf %s "${!DNS_CREDENTIAL_ENVIRONMENT}") -
else
  printf %s "${!DNS_CREDENTIAL_ENVIRONMENT}" | pass insert --multiline "$DNS_PASS_ENTRY"
  pass show "$DNS_PASS_ENTRY" | cmp -s <(printf %s "${!DNS_CREDENTIAL_ENVIRONMENT}") -
fi
```

On resumption, do not recreate the binding: select its retained `DNS_INPUT_ID` and use the shared [protected-input retrieval](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#retrieve-protected-inputs) before the provider procedure. Runtime Kubernetes Secrets are copies, not custody. Continue with the selected provider below.

### deSEC

Start with cert-manager installed, explicit cluster access (`KUBECONFIG`, `KUBE_CONTEXT`), Helm, kubectl and a supplied `DESEC_TOKEN` environment variable authorized for the existing zone. Keep tracing off. Inspect the existing zone and RRsets through deSEC before selecting unused certificate names; never recreate a zone or change delegation/DNSSEC. In the disposable ACME environment, select the supplied token with `export DESEC_TOKEN="$DESEC_FKE_SYSTEMS_ROOT"`.
For a two-store installation, first [retain the supplied DNS credential](#retain-the-supplied-dns-credential) with `DNS_CREDENTIAL_ENVIRONMENT=DESEC_TOKEN` before any provider or runtime use; return here after its comparison succeeds. A standalone supplied-input caller may skip encrypted retention.

Select the authorized service suffix and ACME server once. Keep caller-supplied values; for a disposable exercise use staging and [client-scoped trust](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/README.md#prepare-test-client-trust):

```bash
export DNS_SUFFIX=lab.example.org
export ACME_SERVER=https://acme-v02.api.letsencrypt.org/directory
# Disposable tests instead:
# export ACME_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory
: "${DESEC_TOKEN:?Supply the authorized deSEC token in the environment}"
if [ -n "${VALUES:-}" ]; then
  yq -e '.tls[strenv(CLUSTER_ID)] == null' "$VALUES" >/dev/null
  yq -i '.tls[strenv(CLUSTER_ID)] = {
    "cluster":strenv(CLUSTER_ID),
    "issuer":{"name":"letsencrypt-dns01","server":strenv(ACME_SERVER),
      "accountSecret":"letsencrypt-dns01-account","dnsZones":[strenv(DNS_SUFFIX)]},
    "webhook":{"provider":"desec","release":"desec-webhook","namespace":"cert-manager",
      "chart":"oci://ghcr.io/pr0ton11/helm/cert-manager-desec-webhook","version":"0.1.7",
      "groupName":"acme.pr0ton11.github.com","solverName":"desec",
      "credentialSecret":"desec-token","credentialKeys":{"token":"token"}}
  }' "$VALUES"
fi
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
For a two-store installation, first [retain the supplied DNS credential](#retain-the-supplied-dns-credential) with `DNS_CREDENTIAL_ENVIRONMENT=UNITED_DOMAINS_DNS` before the API lookup below or runtime installation; return here after its comparison succeeds. A standalone supplied-input caller may skip encrypted retention.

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
if [ -n "${VALUES:-}" ]; then
  yq -e '.tls[strenv(CLUSTER_ID)] == null' "$VALUES" >/dev/null
  yq -i '.tls[strenv(CLUSTER_ID)] = {
    "cluster":strenv(CLUSTER_ID),
    "issuer":{"name":"letsencrypt-dns01","server":strenv(ACME_SERVER),
      "accountSecret":"letsencrypt-dns01-account","dnsZones":[strenv(DNS_SUFFIX)]},
    "webhook":{"provider":"united-domains","release":"cert-manager-webhook-ionos","namespace":"cert-manager",
      "chart":"cert-manager-webhook-ionos","repository":"https://fabmade.github.io/cert-manager-webhook-ionos",
      "version":"1.3.1","imageTag":"1.3.1@sha256:66d80f09fd8e922829fe0abed6c46dc4c40e718fd0286aa9fa403ce48a7a5217",
      "groupName":"acme.fabmade.de","solverName":"ionos",
      "apiUrl":"https://dnsapi.united-domains.de/dns/v1","zoneName":strenv(DNS_ZONE),
      "credentialSecret":"ionos-secret","credentialKeys":{"publicKey":"IONOS_PUBLIC_PREFIX","secretKey":"IONOS_SECRET"}}
  }' "$VALUES"
fi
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

For deliberate changes in an inventory-backed installation, edit the selected `tls` fields and derive the native issuer below. Changing its server is a CA/account change, not application configuration. Keep production and staging choices distinct; do not change an issuer merely to retry a failed challenge. A standalone operator without inventory retains the supplied native configuration independently and can use `kubectl edit clusterissuer letsencrypt-dns01 --context "$KUBE_CONTEXT"`.

### Derive retained issuer and storage inputs

The inventory-backed path retains typed `tls` selections before native installation. Bind the DNS API's protected input explicitly to its cluster owner, purpose and environment destination through the [protected-input procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#retain-a-protected-input); never infer a pass entry or retain the key in TLS values. On resumption select `TLS_SELECTION` from the record, not from filenames. A missing selection blocks reconstruction; do not recreate an account to compensate.

```bash
set -euo pipefail
export TLS_SELECTION="$CLUSTER_ID"
test "$(yq -er '.tls[strenv(TLS_SELECTION)].cluster' "$VALUES")" = "$CLUSTER_ID"
yq -o=json '.tls[strenv(TLS_SELECTION)]' "$VALUES" |
  jq -e '
    .issuer as $i | .webhook as $w |
    {apiVersion:"cert-manager.io/v1",kind:"ClusterIssuer",metadata:{name:$i.name},
     spec:{acme:({server:$i.server,privateKeySecretRef:{name:$i.accountSecret},
       solvers:[{selector:{dnsZones:$i.dnsZones},dns01:{webhook:{
         groupName:$w.groupName,solverName:$w.solverName,
         config:(if $w.provider == "desec" then
           {apiKeySecretRef:{name:$w.credentialSecret,key:$w.credentialKeys.token}}
         elif $w.provider == "united-domains" then
           {apiUrl:$w.apiUrl,zoneName:$w.zoneName,
            publicKeySecretRef:{name:$w.credentialSecret,key:$w.credentialKeys.publicKey},
            secretKeySecretRef:{name:$w.credentialSecret,key:$w.credentialKeys.secretKey}}
         else error("Unsupported DNS01 provider") end)}}}]} +
       (if $i.email then {email:$i.email} else {} end))}}' |
  yq -P > "$CLUSTER_WORK_DIR/dns01-issuer.yaml"
```

Read the native Helm arguments and derive webhook values from the same selection. This only reconstructs local inputs; it does not change a running webhook:

```bash
WEBHOOK_RELEASE=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.release' "$VALUES")
WEBHOOK_CHART=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.chart' "$VALUES")
WEBHOOK_VERSION=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.version' "$VALUES")
WEBHOOK_NAMESPACE=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.namespace' "$VALUES")
WEBHOOK_REPOSITORY=$(yq -r '.tls[strenv(TLS_SELECTION)].webhook.repository // ""' "$VALUES")
HELM_REPOSITORY=()
if [ -n "$WEBHOOK_REPOSITORY" ]; then HELM_REPOSITORY=(--repo "$WEBHOOK_REPOSITORY"); fi
yq -o=json '.tls[strenv(TLS_SELECTION)].webhook' "$VALUES" |
  jq -e 'if .imageTag then {image:{tag:.imageTag}} else {} end' |
  yq -P > "$CLUSTER_WORK_DIR/dns01-webhook.values.yaml"
```

Only when preparing a target without this webhook, restore its runtime credential Secret from the explicit protected binding, then install:

```bash
helm install "$WEBHOOK_RELEASE" "$WEBHOOK_CHART" "${HELM_REPOSITORY[@]}" \
  --version "$WEBHOOK_VERSION" --namespace "$WEBHOOK_NAMESPACE" \
  --kube-context "$KUBE_CONTEXT" --values "$CLUSTER_WORK_DIR/dns01-webhook.values.yaml" \
  --wait=legacy --timeout=5m
```

Once the selected webhook is available (or already exists for a deliberate issuer change), apply the derived issuer:

```bash
kubectl --context "$KUBE_CONTEXT" apply -f "$CLUSTER_WORK_DIR/dns01-issuer.yaml"
kubectl --context "$KUBE_CONTEXT" wait clusterissuer/"$(yq -er '.tls[strenv(TLS_SELECTION)].issuer.name' "$VALUES")" \
  --for=condition=Ready --timeout=2m
```

Do not retain native issuer/webhook values as another authority. Ignore derived `dns01-issuer.yaml` and `dns01-webhook.values.yaml` in installation Git.

For each application-owned external PVC, retain `storage.<selection>` with `deployment`, `name`, `size`, `accessModes`, optional `storageClass` and `volumeMode`; deployment owns its cluster and namespace. Do not infer claims from existing files or inspect live claims as permission to resize them. Select one retained claim and derive its native input before the owning package's ordinary procedure:

```bash
export STORAGE_SELECTION=forgejo-state
yq -o=json '.storage[strenv(STORAGE_SELECTION)]' "$VALUES" |
  jq -e 'select(.deployment != null and .name != null and .size != null and .accessModes != null)' >/dev/null
export STORAGE_DEPLOYMENT
STORAGE_DEPLOYMENT=$(yq -er '.storage[strenv(STORAGE_SELECTION)].deployment' "$VALUES")
test "$(yq -er '.deployments[strenv(STORAGE_DEPLOYMENT)].cluster' "$VALUES")" = "$CLUSTER_ID"
export STORAGE_NAMESPACE
STORAGE_NAMESPACE=$(yq -er '.deployments[strenv(STORAGE_DEPLOYMENT)].namespace' "$VALUES")
yq -o=json '.storage[strenv(STORAGE_SELECTION)]' "$VALUES" |
  jq -e --arg ns "$STORAGE_NAMESPACE" '
    {apiVersion:"v1",kind:"PersistentVolumeClaim",metadata:{name:.name,namespace:$ns},
     spec:({accessModes:.accessModes,resources:{requests:{storage:.size}}} +
       (if .storageClass then {storageClassName:.storageClass} else {} end) +
       (if .volumeMode then {volumeMode:.volumeMode} else {} end))}' |
  yq -P > "$CLUSTER_WORK_DIR/$STORAGE_SELECTION.pvc.yaml"
```

The owning package's procedure applies the selected claim after namespace creation and verifies binding/capacity. Keep generated PVC YAML ignored/rebuildable. Host-specific Proxmox facts belong in `hostFacts.<provider>` (hardware/OS, pool redundancy, uplink/management/routing, bridge and power policy); they are not VM network choices.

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
