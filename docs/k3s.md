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

The K3s Pod range `10.42.0.0/16` and Service range `10.43.0.0/16` must not overlap the site's networks. The commands below select the K3s version and profile; optional configuration fields in the installation schema do not change these commands.

### Bootstrap the VM

Run this block on the workstation for a VM without K3s. SSH runs it as root, using the existing administrator's sudo access where needed. K3s reads the Traefik configuration during bootstrap to preserve client source addresses.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  "if [ \"\$(id -u)\" -eq 0 ]; then exec env API_IPV4='$HOST' bash -s; else exec sudo -n env API_IPV4='$HOST' bash -s; fi" <<'REMOTE'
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

Install cert-manager and its CRDs. Issuer selection and certificate issuance belong to the application procedure; this step requires neither DNS credentials nor public HTTP-01 access.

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

Retain `installation.yaml`, the root, cluster and `base/` `.envrc` selectors, `source-revision`, kubeconfig, trusted host public key and SSH access files independently of the VM. Track selectors, not plaintext access material. A successor also needs their own authorized administrator identity and access to these retained inputs.

Creation is complete. In a fresh Bash shell, follow [Work with an existing cluster](../README.md#work-with-an-existing-cluster) to check that retained access works without the creation shell's exported targets. Stop here for a base-only installation.

For a selected application, hand over the actual cluster directory and shared `installation.yaml`; enter cluster scope, not `base/`, before following its README, for example [Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md). Applications own their DNS, certificate issuance, credentials and backups.
