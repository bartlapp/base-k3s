# Common single-node K3s procedure

Use [cluster bootstrap](#install-k3s) for a new Base VM. For a usable cluster, skip bootstrap and go to [DNS-01 issuer setup](#prepare-dns-01-issuance), [application certificates](#prepare-an-application-certificate), [external PVC rendering](#render-an-external-pvc) or [certificate retirement](#remove-application-certificate). For an independently administered cluster, use the [supplied-access procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#use-supplied-cluster-access) instead of installing K3s.

## Install K3s

### Check the provider handoff

Start after the [Hetzner](hetzner.md#continue-with-k3s) or [Proxmox](proxmox.md#enable-automatic-startup-and-continue) handoff. Require the recorded guest IPv4 API endpoint, working SSH as root or a user with passwordless sudo, and successful provider networking, capacity and egress checks.

Work in the selected cluster directory, not its `base/` directory. If you have not entered it yet, use:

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

Confirm neither the Pod range `10.42.0.0/16` nor the Service range `10.43.0.0/16` overlaps the site's networks. Record the pinned version and profile before bootstrap; a conflicting existing selection blocks creation.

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

Run on the workstation only for a guest without K3s. SSH runs the block as root or via passwordless sudo. Set Traefik to preserve client addresses before K3s starts, and use the verified guest hostname as the explicit node name. Later hostname changes must not silently change the node's identity.

```bash
ssh -F "$WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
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

Require K3s active. If bootstrap fails, inspect the service and [K3s journal](../README.md#follow-kubernetes-events) through retained SSH; do not replay bootstrap over a partial installation.

## Enable workstation access

Retrieve the first-access kubeconfig on the workstation. It grants cluster-admin access; keep it private and do not write credentials into the generated terminal `KUBECONFIG`. The block prepares and checks a separate file for the new cluster:

```bash
yq -e '.clusters[strenv(CLUSTER_ID)].kubeconfig | select(has("context") and (length == 1))' "$VALUES" >/dev/null
RETAINED_KUBECONFIG="$CLUSTER_WORK_DIR/kubeconfig"
mkdir -p "$(dirname "$RETAINED_KUBECONFIG")"
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then cat /etc/rancher/k3s/k3s.yaml; else sudo -n cat /etc/rancher/k3s/k3s.yaml; fi' > "$RETAINED_KUBECONFIG.new"
KUBECONFIG="$RETAINED_KUBECONFIG.new" kubectl config set-cluster default --server="$API_ENDPOINT"
KUBECONFIG="$RETAINED_KUBECONFIG.new" kubectl config rename-context default "$KUBE_CONTEXT"
mv "$RETAINED_KUBECONFIG.new" "$RETAINED_KUBECONFIG"
export KUBECONFIG="$RETAINED_KUBECONFIG"
kubectl --kubeconfig "$RETAINED_KUBECONFIG" --context "$KUBE_CONTEXT" get --raw='/readyz'
```

The explicit export selects this new cluster even if the generated public kubeconfig lists only older clusters. If continuing with independently retained native access, skip the next two blocks and [install cert-manager](#install-certificate-management). If direnv reloads before you finish, restore the bootstrap selection with `export KUBECONFIG="$RETAINED_KUBECONFIG"`.

For two-store access, save the selected cluster directory before the access check takes you to the installation root:

```bash
ACCESS_CLUSTER_DIRECTORY="$WORK_DIR/clusters/$CLUSTER_ID"
```

Follow [Retain first or existing native access](../README.md#retain-first-or-existing-native-access) in this cluster directory using the prepared sibling store. The procedure checks encrypted access before removing the plaintext copy and leaves you at the installation root.

### Return from two-store access preparation

After that check succeeds, return to the saved directory:

```bash
cd "$ACCESS_CLUSTER_DIRECTORY"
```

At the next prompt, use the regenerated public kubeconfig and reloaded `KUBE_CONTEXT` for certificate management.

## Install certificate management

In the cluster's workstation Bash with its first-access or pass-backed kubeconfig selected, install cert-manager and its CRDs. DNS access and public HTTP-01 ingress are not needed for this step.

```bash
helm install cert-manager oci://quay.io/jetstack/charts/cert-manager --kube-context "$KUBE_CONTEXT" \
  --version v1.21.3 --namespace cert-manager --create-namespace \
  --set crds.enabled=true --wait=legacy --timeout 5m
```

## Verify the base

Use the same explicit cluster access from the workstation:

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
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'if [ "$(id -u)" -eq 0 ]; then iptables -S KUBE-ROUTER-FORWARD; else sudo -n iptables -S KUBE-ROUTER-FORWARD; fi'
kubectl --context "$KUBE_CONTEXT" get nodes -o wide
kubectl --context "$KUBE_CONTEXT" version
helm version --short
helm --kube-context "$KUBE_CONTEXT" list --all-namespaces
```

Require the Ready node on the intended internal IPv4 network, a reachable recorded API endpoint, all six deployments available, default `local-path` storage and Traefik ingress with `externalTrafficPolicy: Local`. The policy-rule check confirms NetworkPolicy controller setup, not application isolation. Verify each application's allowed and denied access through the real route in its own acceptance.

After a guest reboot, readiness can precede container recovery. Check actual application access and persistent data before treating the service as recovered.

### Retain access and continue

Check retained access in a fresh Bash, without creation-shell exports. For public profiles use [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#daily-operation) and select the intended cluster. For independently retained native access enter the cluster directory, wait for direnv, and require the intended nodes with `kubectl --kubeconfig "$CLUSTER_WORK_DIR/kubeconfig" --context "$KUBE_CONTEXT" get nodes`. On Proxmox, complete [LAN admission checks](proxmox.md#check-and-maintain-guest-admission) as the endpoints become available. Stop here for a base-only installation.

Hand over the actual cluster directory and `installation.yaml`. Follow [Add a service](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#add-a-service) from the installation root. The selected package owns its credentials, TLS Secret binding and backups. If it needs a new DNS-01 certificate, prepare the issuer once per cluster, then issue the package's certificate when its procedure calls for it. Alternatively, supply its TLS Secret independently.

## Prepare DNS-01 issuance

Use this only for DNS-01 issuance. If using a supplied TLS Secret, skip issuer and webhook setup. DNS-01 needs outbound HTTPS/DNS, not public HTTP-01 ingress. Start in the selected cluster with usable Kubernetes access and cert-manager. For the two-store path [retain or retrieve the supplied DNS runtime key](#retain-the-supplied-dns-credential); for standalone use supply the key independently in `HOSTINGDE_API_KEY`. Both continue at [hosting.de](#hostingde).

### Retain the supplied DNS credential

Use the [prepared operating identity and encrypted store](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#select-the-operating-identity), with tracing off. Use the authorized zone-scoped certificate runtime key, never the service-DNS operator key. Do not initialize recipients, issue a token or widen permissions here.

Select one hosting.de `DNS_PROVIDER_ENTRY` in `.providers` and its granted `DNS_ZONE` for all clusters sharing that grant. If `.dns.provider` points to the runtime binding, reuse its ID; if it points to the separate operator binding, leave it unchanged and select the runtime binding explicitly. Do not infer the ID from the cluster.

If the runtime binding already exists, skip registration. Otherwise select an unused provider ID and the retained `DNS_PASS_ENTRY`. Preserve any existing entry's exact path, even if it is named for a cluster. With the supplied runtime key in `HOSTINGDE_API_KEY`, register the reference:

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

Validate a new binding with the [matching schema and validator](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-changes-to-installationyaml). Confirm the store's existing recipients against the grant. For initial retention or comparison with an already supplied value, use this block; it does not overwrite encrypted entries:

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

For initial setup, [retain the binding and encrypted entry](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retain-local-repositories) before runtime use. When the binding and entry already exist, skip registration and retention. In each selected cluster shell, select the same provider ID and zone and read the retained key:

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

Continue below with this environment value. Each cluster gets a runtime copy of the one retained key. Unset the temporary environment value after use.

### hosting.de

In the cluster's workstation Bash, require cert-manager, explicit Kubernetes access, Helm, kubectl, yq v4, jq and dig. Keep tracing off. Compare authoritative servers with public delegation before issuing; do not recreate zones or change delegation or DNSSEC.

Use chart 1.6.2 from the [pinned upstream source](https://github.com/yxwuxuanl/cert-manager-lego-webhook/tree/56e117a10b3973dfbdc81aba2033e5f2d7b5ea6e). Its [solver configuration](https://github.com/yxwuxuanl/cert-manager-lego-webhook/blob/56e117a10b3973dfbdc81aba2033e5f2d7b5ea6e/internal/solver/config.go) requires omitting `envs`, even an empty map, to use `envFrom.secret`. Never install the stock chart directly: render and restrict its broad Secret/configmap grants below.

The webhook can read the selected issuer's ACME account Secret and DNS runtime Secret, and list/watch Challenges across namespaces. Use one selected ClusterIssuer and its account only. Inspect the cert-manager deployment's arguments: its cluster-resource namespace must be the webhook namespace (`cert-manager` here). Stop if configured differently; do not expand privileges to compensate.

For standalone operation, set `CLUSTER_ID` and `CLUSTER_WORK_DIR` explicitly and supply an equivalent nonsecret record as `VALUES`; no Base provisioning or `pass` is needed. Retain the record without credentials.

If a TLS selection is already retained, [use that record](#derive-retained-issuer-and-storage-inputs) instead of running the two new-selection blocks. For a new selection, set the authorized service suffix once and keep any caller-supplied ACME server. For a disposable exercise use staging and [client-scoped trust](https://github.com/bartlapp/bartl-app/blob/main/records/reference-installation/README.md#prepare-test-client-trust), never disabled TLS verification.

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

Record the new selection and check it with the [installation validator](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-changes-to-installationyaml) before rendering:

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

### Derive retained issuer and storage inputs

For DNS-01, select the cluster's retained TLS record. The rendering blocks do not change the cluster. For PVCs, go directly to [Render an external PVC](#render-an-external-pvc); they do not depend on DNS-01.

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

Render the chart with the selected namespace and restricted roles below. Apply the mixed-namespace final manifest without a namespace override.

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

Inspect the final manifest's roles and bindings before applying; never apply `dns01-webhook.stock.yaml`. Use this restricted render for upgrades too, not stock `helm install` or `helm upgrade`; kubectl owns these objects. A chart-version change requires source review and the RBAC fixtures.

Only for a new target without this webhook, use the previously retrieved `HOSTINGDE_API_KEY` to create its runtime Secret and apply the restricted manifest:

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

Issuer Ready confirms ACME registration, not DNS validation. Return to the application procedure and [issue the application certificate](#prepare-an-application-certificate) once its namespace and connection declaration exist. On resumption inspect the deployment, issuer and roles; reuse the runtime Secret rather than recreating it.

Ignore derived `dns01-issuer.yaml`, `dns01-webhook.values.yaml`, `dns01-webhook.stock.yaml` and `dns01-webhook.yaml` in installation Git.

### Render an external PVC

Use the selected application deployment and its recorded `storage.<selection>` with `deployment`, `name`, `size`, `accessModes` and optional `storageClass` and `volumeMode`. The deployment supplies cluster and namespace; no TLS resources are needed. Do not infer the claim from working files or treat a live claim as authorization to resize it.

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

Return to the owning package to apply the claim after namespace creation and verify binding and capacity. Keep generated PVC YAML ignored and rebuildable.

## Prepare an application certificate

Use the calling package's workstation shell after its namespace and connection declaration exist. It supplies `KUBE_CONTEXT`, `NS`, `TLS_HOST` and `TLS_SECRET`. For a supplied certificate, use the package's `kubectl create secret tls` command with the chain covering `TLS_HOST` and its matching key. The supplier remains responsible for renewing that same Secret; no issuer or Certificate creation is needed.

For DNS-01, require the [prepared `letsencrypt-dns01` issuer](#prepare-dns-01-issuance). On an independent recovery target use the same procedure, not a copied predecessor Secret. Before first issuance, inspect the challenge name at the authorities:

```bash
CERT_DNS_ZONE=$(dig "$TLS_HOST" SOA +noall +answer +authority | awk '$4 == "SOA" {print $1; exit}')
test -n "$CERT_DNS_ZONE"
for server in $(dig +short "$CERT_DNS_ZONE" NS); do
  dig @"$server" "_acme-challenge.$TLS_HOST" TXT +norecurse +noall +comments +answer
done
```

Require no unrelated TXT value or competing issuance for this name before creating the Certificate. While issuance is underway, check authoritative and public TXT answers from another workstation shell; afterward confirm that its TXT value was removed without deleting unrelated values.

```bash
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

Require `TLS_HOST` in the `X509v3 Subject Alternative Name` section. Return to the package with the Ready TLS Secret. DNS-01 does not need the application's A/AAAA route; useful HTTPS access still requires routing to the intended ingress. Application stop or uninstall does not suspend this Certificate's renewal. Use [certificate retirement](#remove-application-certificate) when the consumer is retired.

On resumption inspect the existing Certificate and Secret; do not recreate them. On failure inspect `kubectl --context "$KUBE_CONTEXT" -n "$NS" get certificate,certificaterequest,order,challenge`, `kubectl --context "$KUBE_CONTEXT" -n "$NS" describe challenge` and webhook logs. Fix the DNS, propagation or permissions problem and repeat the wait. Preserve the issuer and account; do not widen grants, switch solvers, copy a certificate or bypass TLS verification.

## Check renewal and endpoint adoption

cert-manager renews automatically. Use this check to exercise renewal and adoption after the application has a usable HTTPS route, not as a prerequisite to installing it. Use the [prepared `cmctl`](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#cert-manager-administration-and-renewal-tests) and the application variables above. Inspect `curl --version`: require curl 7.88 or newer with a TLS backend supporting `--write-out '%{certs}'` (OpenSSL, GnuTLS, Schannel or Rustls). If unavailable, stop and arrange a compatible client. Set `CLIENT_CA_BUNDLE` to the client's complete public or test CA bundle, record the old leaf serial and request renewal:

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

Curl validates the hostname and chain and extracts the leaf from that same HTTPS connection. Require its serial to match the renewed Secret and differ from the old serial. An HTTP response such as 401 is acceptable for this TLS check; malformed, unsupported or missing certificate output is not. Then repeat useful HTTPS acceptance. Traefik adopts the renewed Secret without an application restart, including for Restic's authenticated backend. Do not force a restart. To check a deliberately stopped application, verify its runtime intent and owned Pods during renewal, then check useful service after an explicit ordinary start.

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

Use the retired application's workstation shell and retained `KUBE_CONTEXT`, `NS`, `TLS_HOST` and `TLS_SECRET`. Complete the package's required stop, final capture and finalization first. Keep any controllers, DNS and backup access needed for finalization; clean up certificates before removing the namespace or cluster. Keep a Certificate, Secret and renewal owner needed for retained-state reinstall or any surviving consumer.

For a supplied certificate, follow the supplier's retirement procedure, not the managed Certificate/Challenge steps. If the cluster is live and the selected Secret is no longer needed, use the conditional Secret-deletion step below; otherwise return after supplier cleanup.

For an unavailable, permanently retired cluster, skip all Kubernetes commands. Inspect its retained issuance identity through the authorized DNS provider, remove only confirmed leftover challenge values, perform the DNS check below and return. Unreachability alone does not establish retirement.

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

Require the selected Challenges to have disappeared on a live cluster and successful authoritative and public answers without their TXT values. Check the actual authoritative target for delegated challenge names. If cleanup is stuck, inspect the Challenge and webhook logs, restore the required access and repeat the checks. Do not bypass finalizers. If the provider cleanup fails, remove only the confirmed leftover IDs/values through the authorized provider interface, not a zone or shared TXT RRset.

The TLS Secret may survive Certificate deletion. Only when no other consumer needs it and its retention decision permits deletion:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete secret "$TLS_SECRET" --wait=true --timeout=2m
```

Once finalization is complete (or permanent source retirement is established), no selected Challenges can continue and their TXT values are absent, return to the calling package or [Base cluster removal](../README.md#remove-the-selected-cluster). Keep service DNS used by a replacement, and leave shared issuers, accounts, credentials and cert-manager available to their remaining consumers. Keep the encrypted provider credential for its authorized lifetime. No separate cert-manager or webhook uninstall is needed for VM disposal.
