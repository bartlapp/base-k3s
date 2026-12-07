# Common single-node K3s procedure

Use this after [Hetzner provisioning](hetzner.md#continue-with-k3s) or [Proxmox provisioning](proxmox.md), not instead of provider preparation. It installs the same single-node K3s profile on Debian 13 amd64: Traefik preserving client source addresses, node-local storage, the bundled NetworkPolicy controller and cert-manager. It does not provide HA, replicated storage, application backups or a provider-independent qualification guarantee.

## Install K3s

### Check the provider handoff

Start in workstation Bash with direnv enabled. The provider procedure must have retained:

- One recorded self-managed K3s cluster with one server VM, and `clusters.<cluster>.observed.api.endpoint` selecting `https://IPv4:6443`. A routed LAN IPv4 is valid; a public address is not required. The node's address and route are verified at handoff; bootstrap below establishes the API listener.
- `CLUSTER_WORK_DIR=$WORK_DIR/clusters/$CLUSTER_ID/base`, an `ssh.config` with alias `$CLUSTER_ID-node1`, and a retained verified `known_hosts` file bound to the VM's native identity. SSH uses root or an administrator such as `debian` with noninteractive passwordless sudo. Do not convert an existing administrator login to root SSH.
- Verified compute and disk capacity for the selected workloads and reconstruction staging, with the accepted node-local persistence/host-loss boundary. The provider must have established the authorized SSH/API administrator networks and admitted application-client networks, including routing/firewall behavior.
- Working node DNS resolution, Debian package access, HTTPS downloads for the installer, image registries and charts, and required application egress. Application public DNS and certificate-validation reachability are separate prerequisites of the selected application and issuer.

Enter the cluster directory before continuing; it loads only cluster access, not provider-derived environment fields. Do not run these commands from the provider `base/` directory:

```bash
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
```

The explicit activation also works in a Bash session without a prompt hook. Derive the API address from the authoritative record:

```bash
set -euo pipefail
umask 077
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")
[[ "$API_ENDPOINT" =~ ^https://([0-9]{1,3}\.){3}[0-9]{1,3}:6443$ ]]
HOST=${API_ENDPOINT#https://}
HOST=${HOST%:6443}
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'if [ "$(id -u)" -ne 0 ]; then sudo -n true; fi'
```

An API address is not a `nodeIP` selection: K3s chooses its node address from the VM's networking. The TLS SAN below permits access via the recorded endpoint; it does not force that address onto an interface. Verify actual node addresses and routing below. Stop if the default K3s pod range `10.42.0.0/16` or service range `10.43.0.0/16` overlaps this site's routed networks; this fixed profile does not apply custom network ranges.

The executable selections below pin K3s and cert-manager. They do not consume optional `clusters.<cluster>.configuration` fields such as `version`, `clusterCIDR`, `serviceCIDR`, `clusterDNS`, `disable` or `tlsSANs`. The installed components and SAN come from these commands, not those fields. Do not assume changing a record changes a running cluster or these commands; reconcile a conflicting profile before installation.

### Bootstrap the VM

Run this complete block on the workstation. SSH executes the enclosed commands in a privileged Bash on the VM; root works directly and an existing non-root administrator uses passwordless sudo. No interactive remote shell or temporary script is needed. K3s loads the [HelmChartConfig manifest](https://docs.k3s.io/helm#customizing-packaged-components-with-helmchartconfig) during bootstrap.

This is first installation, not repair of a partial installation:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  "if [ \"\$(id -u)\" -eq 0 ]; then exec env API_IPV4='$HOST' bash -s; else exec sudo -n env API_IPV4='$HOST' bash -s; fi" <<'REMOTE'
set -euo pipefail
umask 077
test ! -e /etc/systemd/system/k3s.service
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
INSTALL_K3S_VERSION='v1.36.5+k3s1' sh ./k3s-install.sh server \
  --write-kubeconfig-mode=600 --tls-san "$API_IPV4"
systemctl status k3s --no-pager
REMOTE
```

Require K3s to be active. The block returns to the workstation automatically. On failure, inspect the existing service and journal through the retained SSH account; do not replay bootstrap over a partial installation.

## Enable workstation access

On the workstation, retrieve the new cluster's kubeconfig. It grants cluster-admin access; keep it private. The temporary file becomes the active kubeconfig only after configuration succeeds:

```bash
mkdir -p "$(dirname "$KUBECONFIG")"
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then cat /etc/rancher/k3s/k3s.yaml; else sudo -n cat /etc/rancher/k3s/k3s.yaml; fi' > "$KUBECONFIG.new"
KUBECONFIG="$KUBECONFIG.new" kubectl config set-cluster default --server="$API_ENDPOINT"
KUBECONFIG="$KUBECONFIG.new" kubectl config rename-context default "$KUBE_CONTEXT"
mv "$KUBECONFIG.new" "$KUBECONFIG"
kubectl --context "$KUBE_CONTEXT" get --raw='/readyz'
```

## Install certificate management

This installs cert-manager and its CRDs only. It creates no Issuer, ClusterIssuer or application certificate, chooses neither DNS01 nor HTTP01, and changes no firewall rules. Follow the selected application’s certificate procedure and issuer requirements; DNS01 credentials and implementation are not supplied by this base. HTTP01 requires the appropriate public DNS and inbound route only when that validation method is chosen.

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

### Retain access and continue

Retain `installation.yaml`, the root, cluster and `base/` `.envrc` selectors, `source-revision`, kubeconfig, trusted host public key and SSH access files independently of the VM. Track selectors, not plaintext access material. A successor also needs their own authorized administrator identity and access to these retained inputs.

Creation is complete. In a fresh Bash shell, follow [Work with an existing cluster](../README.md#work-with-an-existing-cluster) to check that retained access works without the creation shell's exported targets. Stop here for a base-only installation.

For infrastructure qualification, continue with the separate [functional qualification](qualification.md). Its temporary workloads and controlled guest reboot are not required for every ordinary connection.

For a selected application, hand over the actual cluster directory and shared `installation.yaml`; enter cluster scope, not `base/`, before following its README, for example [Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md). Applications own their DNS, certificate issuance, credentials and backups.
