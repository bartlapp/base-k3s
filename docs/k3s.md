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
yq -e '.clusters[strenv(CLUSTER_ID)].kubeconfig | select(has("context") and (length == 1))' "$VALUES" >/dev/null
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
```

Require a Ready node, six available deployments, default `local-path` storage and Traefik ingress with `externalTrafficPolicy: Local`. Application allowlists still own admission; their acceptance checks verify allowed and denied requests through the actual route. Check that the reported internal node IPv4 belongs to the intended node network and that the workstation reaches the recorded API endpoint. Provider firewall/routing verification remains in the selected provider procedure. The policy-rule check establishes controller setup, not application traffic isolation. Storage is node-local, not replicated.

After a guest reboot, readiness can precede container recovery. Check actual application access and persistent data before treating the service as recovered.

### Retain access and continue

Creation is complete. In a fresh Bash shell, follow the Operator manual's [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation) to check retained access without the creation shell's exported targets. Stop here for a base-only installation.

For a selected application, hand over the actual cluster directory and shared `installation.yaml`; enter cluster scope, not `base/`, before following its README, for example [Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md). Prepare certificates separately below, or supply existing TLS Secrets. Packages own their Secret bindings, credentials and backups.

## Prepare DNS-01 issuance

Use [hosting.de](#hostingde) with the unmodified upstream lego webhook. DNS-01 needs outbound HTTPS/DNS, not public HTTP-01 ingress. Certificate issuance stays independent of application releases; independently supplied TLS Secrets remain supported. Before runtime installation in a two-store installation, complete [Retain the supplied DNS credential](#retain-the-supplied-dns-credential). Standalone operation may keep the supplied environment input independently, without a pass store.

### Retain the supplied DNS credential

Start with tracing disabled and the installation's approved encrypted store selected through the [operating-identity procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#select-the-operating-identity). Use only the authorized zone-scoped certificate runtime key, never the separate provider administration/operator token. Do not obtain a new token, initialize recipients or expand provider permissions here.

Select `DNS_PROVIDER_ENTRY` explicitly from `.providers` and `DNS_ZONE` from the authorized grant. One hosting.de provider record owns this zone/grant's runtime credential for all clusters. If `.dns.provider` identifies that runtime record, select its recorded ID; if it identifies the separate service-DNS operator credential, leave it unchanged and explicitly select the runtime record instead. Do not infer the credential entry from a cluster ID.

Only when no canonical runtime binding exists, select an unused provider ID and `DNS_PASS_ENTRY` once. Preserve an existing encrypted entry's exact path, even if it is named under `clusters/cluster-1/`; do not rename or copy ciphertext to fit a naming convention. Inspect `.providers` and existing credential references first. With the supplied runtime key already in `HOSTINGDE_API_KEY`, register the reference:

```bash
set +x
set -euo pipefail
: "${DNS_PROVIDER_ENTRY:?Select the canonical runtime provider ID}"
: "${DNS_ZONE:?Select the authorized DNS zone}"
: "${DNS_PASS_ENTRY:?Select the retained encrypted entry path}"
: "${HOSTINGDE_API_KEY:?Supply the authorized certificate runtime key}"
export DNS_PROVIDER_ENTRY DNS_ZONE DNS_PASS_ENTRY
STORE=$(yq -er '.credentials.passStore' "$VALUES")
test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/$STORE"
yq -e '.providers[strenv(DNS_PROVIDER_ENTRY)] == null' "$VALUES" >/dev/null
yq -i '.providers[strenv(DNS_PROVIDER_ENTRY)] = {
  "type":"hostingde",
  "scope":{"zone":strenv(DNS_ZONE)},
  "credentials":{"passEntry":strenv(DNS_PASS_ENTRY)}
}' "$VALUES"
```

Validate the record with the [matching schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record). Verify the store's existing recipients against the approved access grant first. Retain the supplied bytes once, or compare an already retained value without overwriting it. This block also checks a supplied key against an existing canonical binding:

```bash
set +x
set -euo pipefail
: "${DNS_PROVIDER_ENTRY:?Select the canonical runtime provider ID}"
: "${DNS_ZONE:?Select the authorized DNS zone}"
: "${HOSTINGDE_API_KEY:?Supply the authorized certificate runtime key}"
export DNS_PROVIDER_ENTRY DNS_ZONE
STORE=$(yq -er '.credentials.passStore' "$VALUES")
test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/$STORE"
yq -e '.providers[strenv(DNS_PROVIDER_ENTRY)] |
  ((.type == "hostingde") and (.scope.zone == strenv(DNS_ZONE)))' "$VALUES" >/dev/null
DNS_PASS_ENTRY=$(yq -er '.providers[strenv(DNS_PROVIDER_ENTRY)].credentials.passEntry' "$VALUES")
test ! -L "$PASSWORD_STORE_DIR/$DNS_PASS_ENTRY.gpg"
if [ ! -e "$PASSWORD_STORE_DIR/$DNS_PASS_ENTRY.gpg" ]; then
  printf %s "$HOSTINGDE_API_KEY" | pass insert --multiline "$DNS_PASS_ENTRY"
fi
pass show "$DNS_PASS_ENTRY" | cmp -s <(printf %s "$HOSTINGDE_API_KEY") -
unset HOSTINGDE_API_KEY
```

Commit the binding and encrypted entry through the installation's custody procedure before runtime use. On every subsequent cluster or fresh shell, skip registration and retention. Select the same canonical provider ID and authorized zone, then retrieve the retained key:

```bash
set +x
set -euo pipefail
unset HOSTINGDE_API_KEY
: "${DNS_PROVIDER_ENTRY:?Select the canonical runtime provider ID}"
: "${DNS_ZONE:?Select the authorized DNS zone}"
export DNS_PROVIDER_ENTRY DNS_ZONE
STORE=$(yq -er '.credentials.passStore' "$VALUES")
test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/$STORE"
yq -e '.providers[strenv(DNS_PROVIDER_ENTRY)] |
  ((.type == "hostingde") and (.scope.zone == strenv(DNS_ZONE)))' "$VALUES" >/dev/null
DNS_PASS_ENTRY=$(yq -er '.providers[strenv(DNS_PROVIDER_ENTRY)].credentials.passEntry' "$VALUES")
test ! -L "$PASSWORD_STORE_DIR/$DNS_PASS_ENTRY.gpg"
HOSTINGDE_API_KEY=$(pass show "$DNS_PASS_ENTRY")
test -n "$HOSTINGDE_API_KEY"
export HOSTINGDE_API_KEY
```

Continue with hosting.de below in each selected cluster. Runtime Kubernetes Secrets are per-cluster copies of this one retained key, not additional credential registrations. Unset the temporary environment value after use. The operator credential remains outside runtime and is never retrieved by these blocks.

### hosting.de

Start in the cluster's workstation Bash shell with cert-manager installed, explicit `KUBECONFIG`/`KUBE_CONTEXT`, Helm, kubectl, Mike Farah yq v4, jq and dig. Supply only the authorized zone-scoped runtime credential as `HOSTINGDE_API_KEY`; never use a provider operator/admin token in Kubernetes. Keep tracing off. Complete encrypted retention above first for the two-store path. Verify the selected zone's authoritative servers and public delegation agree before issuing: a zone visible through the API alone is not public DNS. Do not recreate zones or change delegation/DNSSEC here.

The [upstream source at 56e117a10b3973dfbdc81aba2033e5f2d7b5ea6e](https://github.com/yxwuxuanl/cert-manager-lego-webhook/tree/56e117a10b3973dfbdc81aba2033e5f2d7b5ea6e) supplies chart 1.6.2 and lego provider `hostingde`. Its [configuration](https://github.com/yxwuxuanl/cert-manager-lego-webhook/blob/56e117a10b3973dfbdc81aba2033e5f2d7b5ea6e/internal/solver/config.go) accepts `envFrom.secret`; omit solver `envs` entirely because even an empty map takes precedence over the Secret. The stock chart grants broad Secret/configmap reads. **Never install it directly.** Render locally and replace its webhook role before any apply, as below. No fork or custom webhook binary is required.

The solver reconstructs key authorization from the selected issuer's ACME account private key. Consequently this integration exposes exactly that account Secret, as well as the DNS runtime Secret, to the webhook. Its informer also lists/watches Challenges in all namespaces. The procedure grants neither Secret listing nor arbitrary Secret/configmap reads, nor namespaced Issuer access. Use one selected ClusterIssuer and its account only. The cert-manager cluster-resource namespace must be the webhook namespace (`cert-manager` in this recipe); inspect the cert-manager deployment's arguments and stop if configured differently. Do not silently expand privileges to compensate.

Choose the authorized service suffix and ACME server once; keep caller-supplied values. Use staging for a disposable exercise and [client-scoped trust](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/README.md#prepare-test-client-trust), never disabled TLS verification. This recipe has not yet been validated through live cert-manager issuance with hosting.de; registration Ready alone does not qualify it.

```bash
set +x
set -euo pipefail
: "${DNS_SUFFIX:?Select the authorized service suffix hosted in the delegated zone}"
export DNS_SUFFIX
export ACME_SERVER=${ACME_SERVER:-https://acme-v02.api.letsencrypt.org/directory}
# Disposable tests instead:
# export ACME_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory
: "${HOSTINGDE_API_KEY:?Supply the authorized DNS runtime credential}"
dig +trace "$DNS_SUFFIX" SOA
```

In an inventory-backed installation, retain this new selection once, validate it with the [installation validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record), then continue below. On resumption reuse the existing selection, not this registration block:

```bash
yq -e '.tls[strenv(CLUSTER_ID)] == null' "$VALUES" >/dev/null
yq -i '.tls[strenv(CLUSTER_ID)] = {
  "cluster":strenv(CLUSTER_ID),
  "issuer":{"name":"letsencrypt-dns01","server":strenv(ACME_SERVER),
    "accountSecret":"letsencrypt-dns01-account","dnsZones":[strenv(DNS_SUFFIX)]},
  "webhook":{"provider":"hostingde","release":"hostingde-webhook","namespace":"cert-manager",
    "chart":"cert-manager-lego-webhook","repository":"https://yxwuxuanl.github.io/cert-manager-lego-webhook/",
    "version":"1.6.2","groupName":"lego.dns-solver","solverName":"lego-solver",
    "credentialSecret":"hostingde-dns-runtime","credentialKeys":{"apiKey":"HOSTINGDE_API_KEY"}}
}' "$VALUES"
```

A standalone operator may supply an equivalent nonsecret record as `VALUES` and select `CLUSTER_ID`/`CLUSTER_WORK_DIR` explicitly; no pass store or Base provisioning is required. Retain that record independently. Do not put credentials in it. Application/firewall admission remains separate from issuance.

### Derive retained issuer and storage inputs

Select `TLS_SELECTION` from the retained record. Bind credential custody either to its canonical provider reference or to the explicit protected-input binding above, whose destination is `HOSTINGDE_API_KEY`. Missing selections block reconstruction. These blocks only derive local native inputs until the explicit apply steps.

```bash
set -euo pipefail
export TLS_SELECTION="$CLUSTER_ID"
test "$(yq -er '.tls[strenv(TLS_SELECTION)].cluster' "$VALUES")" = "$CLUSTER_ID"
yq -o=json '.tls[strenv(TLS_SELECTION)]' "$VALUES" |
  jq -e '
    .issuer as $i | .webhook as $w |
    if $w.provider != "hostingde" or $w.credentialKeys != {apiKey:"HOSTINGDE_API_KEY"}
    then error("Unsupported DNS01 provider or credential key") else
    {apiVersion:"cert-manager.io/v1",kind:"ClusterIssuer",metadata:{name:$i.name},
     spec:{acme:({server:$i.server,privateKeySecretRef:{name:$i.accountSecret},
       solvers:[{selector:{dnsZones:$i.dnsZones},dns01:{webhook:{
         groupName:$w.groupName,solverName:$w.solverName,
         config:{provider:"hostingde",envFrom:{secret:{
           name:$w.credentialSecret,namespace:$w.namespace}}}}}}]} +
       (if $i.email then {email:$i.email} else {} end))}} end' |
  yq -P > "$CLUSTER_WORK_DIR/dns01-issuer.yaml"
```

Read native Helm arguments and derive values from the same selection. The chart version and group/solver below are the reviewed integration, not compatibility switches:

```bash
export WEBHOOK_RELEASE WEBHOOK_NAMESPACE DNS_CREDENTIAL_SECRET ACME_ACCOUNT_SECRET ISSUER_NAME
WEBHOOK_RELEASE=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.release' "$VALUES")
WEBHOOK_CHART=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.chart' "$VALUES")
WEBHOOK_VERSION=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.version' "$VALUES")
WEBHOOK_NAMESPACE=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.namespace' "$VALUES")
WEBHOOK_REPOSITORY=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.repository' "$VALUES")
DNS_CREDENTIAL_SECRET=$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.credentialSecret' "$VALUES")
ACME_ACCOUNT_SECRET=$(yq -er '.tls[strenv(TLS_SELECTION)].issuer.accountSecret' "$VALUES")
ISSUER_NAME=$(yq -er '.tls[strenv(TLS_SELECTION)].issuer.name' "$VALUES")
test "$WEBHOOK_CHART" = cert-manager-lego-webhook
test "$WEBHOOK_VERSION" = 1.6.2
test "$WEBHOOK_REPOSITORY" = https://yxwuxuanl.github.io/cert-manager-lego-webhook/
test "$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.groupName' "$VALUES")" = lego.dns-solver
test "$(yq -er '.tls[strenv(TLS_SELECTION)].webhook.solverName' "$VALUES")" = lego-solver
test "$DNS_CREDENTIAL_SECRET" != "$ACME_ACCOUNT_SECRET"
printf '%s\n' 'groupName: lego.dns-solver' > "$CLUSTER_WORK_DIR/dns01-webhook.values.yaml"
```

Render the unmodified chart locally. Refuse unknown API/kind pairs, then stamp the selected namespace on every known namespaced chart object: ServiceAccount, Service, Deployment, Certificate and Issuer. Replace the entire webhook ClusterRole, not just its first rule. Append namespace-scoped, name-limited roles for credentials and delegated API-server authentication. The latter allows only the standard `extension-apiserver-authentication` ConfigMap in `kube-system`; its name-filtered list/watch supports the API-server authentication controller. Apply the mixed-namespace final manifest without a namespace override.

```bash
helm template "$WEBHOOK_RELEASE" "$WEBHOOK_CHART" \
  --repo "$WEBHOOK_REPOSITORY" --version "$WEBHOOK_VERSION" \
  --namespace "$WEBHOOK_NAMESPACE" --values "$CLUSTER_WORK_DIR/dns01-webhook.values.yaml" \
  > "$CLUSTER_WORK_DIR/dns01-webhook.stock.yaml"
yq ea -e '[select(.kind == "ClusterRole" and .metadata.name == strenv(WEBHOOK_RELEASE))] | length == 1' \
  "$CLUSTER_WORK_DIR/dns01-webhook.stock.yaml" >/dev/null
yq ea -e '[select((
  (.apiVersion == "v1" and (.kind == "ServiceAccount" or .kind == "Service")) or
  (.apiVersion == "apps/v1" and .kind == "Deployment") or
  (.apiVersion == "cert-manager.io/v1" and (.kind == "Certificate" or .kind == "Issuer")) or
  (.apiVersion == "rbac.authorization.k8s.io/v1" and (.kind == "ClusterRole" or .kind == "ClusterRoleBinding")) or
  (.apiVersion == "apiregistration.k8s.io/v1" and .kind == "APIService")
) | not)] | length == 0' "$CLUSTER_WORK_DIR/dns01-webhook.stock.yaml" >/dev/null
yq '(select(.kind == "ClusterRole" and .metadata.name == strenv(WEBHOOK_RELEASE)).rules) = [
  {"apiGroups":["authorization.k8s.io"],"resources":["subjectaccessreviews"],"verbs":["create"]},
  {"apiGroups":["acme.cert-manager.io"],"resources":["challenges"],"verbs":["list","watch"]},
  {"apiGroups":["cert-manager.io"],"resources":["clusterissuers"],"resourceNames":[strenv(ISSUER_NAME)],"verbs":["get"]}
]' "$CLUSTER_WORK_DIR/dns01-webhook.stock.yaml" |
  yq '(select(.kind == "ServiceAccount" or .kind == "Service" or .kind == "Deployment" or
    .kind == "Certificate" or .kind == "Issuer").metadata.namespace) = strenv(WEBHOOK_NAMESPACE)' \
  > "$CLUSTER_WORK_DIR/dns01-webhook.yaml"
cat >> "$CLUSTER_WORK_DIR/dns01-webhook.yaml" <<EOF
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: $WEBHOOK_RELEASE-runtime
  namespace: $WEBHOOK_NAMESPACE
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    resourceNames: ["$DNS_CREDENTIAL_SECRET", "$ACME_ACCOUNT_SECRET"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: $WEBHOOK_RELEASE-runtime
  namespace: $WEBHOOK_NAMESPACE
subjects:
  - kind: ServiceAccount
    name: $WEBHOOK_RELEASE
    namespace: $WEBHOOK_NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: $WEBHOOK_RELEASE-runtime
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: $WEBHOOK_RELEASE-authentication
  namespace: kube-system
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["extension-apiserver-authentication"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: $WEBHOOK_RELEASE-authentication
  namespace: kube-system
subjects:
  - kind: ServiceAccount
    name: $WEBHOOK_RELEASE
    namespace: $WEBHOOK_NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: $WEBHOOK_RELEASE-authentication
EOF
```

Inspect the final manifest's roles and bindings before applying; never apply `dns01-webhook.stock.yaml`. No broad read grant is installed even temporarily. Keep the final render as the upgrade path too: never run `helm install` or `helm upgrade` against the stock chart. Rendered objects are managed by kubectl, not by a Helm release. Do not change chart versions without reviewing their source and rerunning the RBAC fixtures.

Only when preparing a target without this webhook, retrieve the retained runtime key through its responsible custody reference, create its runtime copy, then apply the restricted render:

```bash
set +x
: "${HOSTINGDE_API_KEY:?Retrieve the retained DNS runtime credential}"
kubectl --context "$KUBE_CONTEXT" -n "$WEBHOOK_NAMESPACE" create secret generic "$DNS_CREDENTIAL_SECRET" \
  --from-file=HOSTINGDE_API_KEY=<(printf %s "$HOSTINGDE_API_KEY")
kubectl --context "$KUBE_CONTEXT" apply -f "$CLUSTER_WORK_DIR/dns01-webhook.yaml"
kubectl --context "$KUBE_CONTEXT" -n "$WEBHOOK_NAMESPACE" rollout status deployment/"$WEBHOOK_RELEASE" --timeout=5m
kubectl --context "$KUBE_CONTEXT" wait apiservice/v1alpha1.lego.dns-solver --for=condition=Available --timeout=2m
```

Apply the derived issuer only after the webhook is available (or for a deliberate issuer change). Its account Secret is created by cert-manager, not copied from another cluster. Changing the server is a CA/account decision, not a way to retry a failed challenge:

```bash
kubectl --context "$KUBE_CONTEXT" apply -f "$CLUSTER_WORK_DIR/dns01-issuer.yaml"
kubectl --context "$KUBE_CONTEXT" wait clusterissuer/"$(yq -er '.tls[strenv(TLS_SELECTION)].issuer.name' "$VALUES")" \
  --for=condition=Ready --timeout=2m
```

Issuer Ready confirms ACME registration, not DNS validation. Continue with [Prepare an application certificate](#prepare-an-application-certificate), then [renewal and endpoint adoption](#check-renewal-and-endpoint-adoption). Check authoritative and public TXT answers during the Challenge and confirm its value is removed afterwards without removing unrelated values. On failure inspect CertificateRequest, Order, Challenge and webhook logs, preserve the account and fix DNS/permissions; do not recreate the issuer or widen grants. On resumption inspect the selected deployment, ClusterIssuer and Roles, and reuse custody rather than recreating the runtime Secret.

For teardown, follow [Remove application certificate](#remove-application-certificate). Application uninstall does not remove these independently managed Certificates or suspend renewal.

Do not retain generated manifests as another authority. Ignore derived `dns01-issuer.yaml`, `dns01-webhook.values.yaml`, `dns01-webhook.stock.yaml` and `dns01-webhook.yaml` in installation Git.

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

The owning package's procedure applies the selected claim after namespace creation and verifies binding/capacity. Keep generated PVC YAML ignored/rebuildable.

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
  openssl base64 -d -A | openssl x509 -noout -subject -issuer -dates -text
```

Require the selected hostname in the `X509v3 Subject Alternative Name` section of the certificate text. This inspection works with OpenSSL and macOS LibreSSL. Return to the package's installation step with the ready TLS Secret. Application DNS must reach the intended ingress for useful HTTPS access, but its A/AAAA route is not required for DNS-01 validation. The Certificate has no application Helm ownership; removing or stopping the application does not remove or suspend renewal.

On resumption, inspect the existing Certificate and Secret instead of recreating them. On failure, inspect `kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificate,certificaterequest,order,challenge` and `kubectl --context "$KUBE_CONTEXT" -n "$NS" describe challenge`. Correct the reported provider, credential, DNS or propagation problem, then repeat the wait. Do not switch solver, copy a certificate or bypass TLS verification.

For an independently supplied certificate, skip issuer and Certificate creation. Use the calling package's `kubectl create secret tls` command with a chain covering `TLS_HOST` and its matching key. Its existing supplier remains responsible for renewal of that same Secret; there is no application mode switch.

## Check renewal and endpoint adoption

cert-manager schedules renewal. To deliberately exercise it, use [cmctl](https://cert-manager.io/docs/reference/cmctl/) from the workstation with the same application variables and validating client trust. The endpoint check requires curl 7.88 or newer with a TLS backend supporting `--write-out '%{certs}'` (OpenSSL, GnuTLS, Schannel or Rustls); inspect `curl --version` before requesting renewal. If unavailable, stop and arrange a compatible workstation curl explicitly; do not install tools automatically or fall back to an unsupported backend. Supply `CLIENT_CA_BUNDLE` as the client's complete public or test CA bundle. Record the current leaf serial in the shell, then request renewal:

```bash
set -euo pipefail
OLD_SERIAL=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' | openssl base64 -d -A | openssl x509 -noout -serial)
cmctl renew "$TLS_SECRET" --context "$KUBE_CONTEXT" --namespace "$NS"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificate "$TLS_SECRET" -w
```

Stop the watch with Ctrl-c after the new issuance completes. An already-Ready condition alone can still describe the old certificate. Compare the new Secret and the leaf actually served on a fresh HTTPS connection:

```bash
set -euo pipefail
NEW_SERIAL=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' | openssl base64 -d -A | openssl x509 -noout -serial)
test "$NEW_SERIAL" != "$OLD_SERIAL"
ENDPOINT_SERIAL=$(curl --cacert "$CLIENT_CA_BUNDLE" --silent --show-error --output /dev/null \
  --write-out '%{certs}' "https://$TLS_HOST/" | openssl x509 -noout -serial)
test "$ENDPOINT_SERIAL" = "$NEW_SERIAL"
```

Curl verifies the chain and hostname and supplies the certificate from that same HTTPS connection to `openssl x509`, which also works with macOS LibreSSL. Its leaf serial must match the renewed Secret and differ from the old serial. An HTTP authentication response such as 401 is acceptable for this TLS check, so do not add `--fail`. Missing, unsupported or malformed certificate output must stop the check, not bypass it. Then repeat useful HTTPS acceptance. Traefik adopts the ingress Secrets without application restarts, including Restic's native authenticated backend. Do not force a restart to make this check pass. A deliberately stopped application must remain stopped; check its current runtime intent and owned Pods during renewal, then test useful service after an explicit ordinary start.

Confirm challenge cleanup at every authoritative server:

```bash
CERT_DNS_ZONE=$(dig "$TLS_HOST" SOA +noall +answer +authority | awk '$4 == "SOA" {print $1; exit}')
test -n "$CERT_DNS_ZONE"
for server in $(dig +short "$CERT_DNS_ZONE" NS); do
  dig @"$server" "_acme-challenge.$TLS_HOST" TXT +norecurse +noall +comments +answer
done
kubectl --context "$KUBE_CONTEXT" -n "$NS" get challenges
```

Require authoritative answers with no run-owned TXT value and no pending challenge. Keep the webhook and credentials available until cert-manager finishes cleanup. For permanent retirement, continue with [Remove application certificate](#remove-application-certificate).

## Remove application certificate

Use the retired application's workstation shell and retained `KUBE_CONTEXT`, `NS`, `TLS_HOST` and `TLS_SECRET` from its package procedure. First complete the package's required stop/final capture and finalization; keep any controllers, backup access and DNS access it still needs. Perform certificate cleanup before deleting its namespace or the cluster. If the certificate or Secret is needed for retained-state reinstall or by any surviving consumer, keep it and its renewal owner.

For an independently supplied certificate, skip the managed Certificate/Challenge steps below and use its supplier's retirement procedure. Preserve shared issuance/renewal resources. On a live cluster, the selected Secret may be deleted through the conditional Secret-deletion step below; otherwise return to the calling package after supplier-owned cleanup.

If the source cluster is unavailable and has already been permanently retired, do not restart it just for uninstall. Skip all live-cluster commands below. Use the retained issuance identity and authorized DNS-provider access to inspect and remove only its confirmed leftover challenge values, perform the DNS-check block below, then return to the caller. Unreachability alone does not establish retirement; unresolved source execution still blocks disposal.

For the Certificate created by [Prepare an application certificate](#prepare-an-application-certificate), inspect its identity and active issuance before deleting only that selected Certificate:

```bash
set -euo pipefail
kubectl --context "$KUBE_CONTEXT" -n "$NS" get "certificate/$TLS_SECRET" -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificaterequests,orders,challenges -o yaml
```

Confirm its `spec.secretName` and hostname match the retired consumer. Identify its CertificateRequests, Orders and Challenges through their owner references; note any presented TXT names/values before deletion. Leave unrelated objects alone. Keep cert-manager, the selected issuer/account, webhook and runtime credential available for Challenge finalizers.

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete "certificate/$TLS_SECRET" --wait=true --timeout=10m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificaterequests,orders,challenges -o yaml
```

Check DNS for the selected hostname (also on the permanently retired-source path):

```bash
set -euo pipefail
CERT_DNS_ZONE=$(dig "$TLS_HOST" SOA +noall +answer +authority | awk '$4 == "SOA" {print $1; exit}')
test -n "$CERT_DNS_ZONE"
CERT_DNS_SERVERS=$(dig +short "$CERT_DNS_ZONE" NS)
test -n "$CERT_DNS_SERVERS"
for server in $CERT_DNS_SERVERS; do
  dig @"$server" "_acme-challenge.$TLS_HOST" TXT +norecurse +noall +comments +answer
done
for resolver in 1.1.1.1 8.8.8.8; do
  dig @"$resolver" "_acme-challenge.$TLS_HOST" TXT +noall +comments +answer
done
```

Certificate deletion alone does not establish dependent Challenge cleanup. Require its Challenges to have disappeared and successful authoritative/public DNS answers with none of their run-owned TXT values; preserve pre-existing or other consumers' values. For delegated challenge names, check their actual authoritative target too. If cleanup is stuck, inspect the affected Challenge and webhook logs, restore the required access and repeat these checks. Do not bypass finalizers. If provider cleanup failed, inspect the selected zone through its authorized provider interface and remove only the confirmed run-owned leftover record IDs/values, not an entire zone or a shared TXT RRset.

The TLS Secret may survive Certificate deletion. Only when no other consumer needs it and its retention decision permits deletion:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete secret "$TLS_SECRET" --wait=true --timeout=2m
```

Return to the calling package's remaining namespace/data disposition, or [Remove the selected cluster](../README.md#remove-the-selected-cluster). The return checkpoint is completed application finalization (or established permanent source retirement), no relevant Challenges able to continue and no run-owned challenge TXT values. Do not remove service DNS now used by a replacement.

No separate cert-manager/webhook uninstall is needed before VM disposal. Keep shared issuers, accounts, runtime credentials and cert-manager available to their remaining consumers. Retain the encrypted provider credential until its authorized lifetime ends.
