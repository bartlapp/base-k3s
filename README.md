# K3s base

An example base for Bartlized services: independent single-node K3s clusters on Hetzner or Proxmox, each running on a Debian 13 amd64 VM with Traefik, node-local storage, NetworkPolicy and cert-manager. Each pass through this recipe adds one cluster to the installation.

This repository contains the maintained public recipe and context tools. Keep actual installation records, protected inputs, internal operating decisions and raw qualification output outside the product repository. Historical private repositories remain archives, not parallel maintained versions.

For changes to this recipe or its context tools, start at [repository instructions](AGENTS.md). The shared [operator-procedure and qualification standard](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#deliver-a-usable-package) governs Base's infrastructure procedures as well as the application handoffs.

- [Prerequisites](#prerequisites)
- [Create a cluster](#get-the-base-recipe)
- [Work with an existing cluster](#work-with-an-existing-cluster)
- [Follow Kubernetes events](#follow-kubernetes-events)
- [Remove a cluster](#remove-the-selected-cluster)

## Prerequisites

Use workstation Bash with the [common operator tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#check-the-workstation) and [direnv hooked into Bash](https://direnv.net/docs/hook.html). Use the selected provider procedure for its additional tools, administrative access, networking and VM prerequisites. Using retained cluster access requires neither provider CLI nor provider credentials. This base supplies node-local persistence, not HA, replicated storage or a host/provider-loss guarantee; application packages own backups and reconstruction.

The creation blocks explicitly activate direnv with `eval "$(direnv export bash)"` where context changes are needed. This runs the approved loader in the current Bash without relying on an interactive prompt. Execute complete fenced blocks directly; do not extract them by line number into a private provisioning script. A supplied checkout at an agreed revision can replace the clone below; set `BASE_REPO` to that checkout without resetting it or switching branches.

## Get the Base recipe

```bash
set -euo pipefail  # Stop creation on command, variable or pipeline errors.
umask 077          # Create access files readable only by this user.

git clone https://github.com/bartlapp/base-k3s.git
cd base-k3s

export BASE_REPO="$PWD"
```

## Select the installation for the new cluster

Choose one starting condition. Both paths continue at [Choose the provider](#choose-the-provider).

### Use an existing installation

Enter its actual installation root, which already contains `installation.yaml` and the approved root `.envrc`:

```bash
cd "$HOME/bartl/acme/acme-installation"
eval "$(direnv export bash)"
```

This loads `WORK_DIR`, `VALUES` and retained installation choices. Do not run the new-installation block.

### Create a new installation

Choose the customer, installation, authorized DNS suffix and absolute storage root. Use a new directory; this block creates the initial record, not a replacement for an existing one:

```bash
# Choose these once
export CUSTOMER_ID=acme
export INSTALLATION_ID="$CUSTOMER_ID"
export BASE_DOMAIN=acme.fke.systems
export WORK_DIR_ROOT="$HOME/bartl"

# Derived paths
export WORK_DIR="$WORK_DIR_ROOT/$CUSTOMER_ID/${INSTALLATION_ID}-installation"
export VALUES="$WORK_DIR/installation.yaml"

mkdir -p "$(dirname "$WORK_DIR")"
mkdir "$WORK_DIR"
yq -n '
  .schemaVersion = 1 |
  .customer = strenv(CUSTOMER_ID) |
  .installation = strenv(INSTALLATION_ID) |
  .dns.root = strenv(BASE_DOMAIN)
' > "$VALUES"

cp "$BASE_REPO/installation.envrc" "$WORK_DIR/.envrc"
cd "$WORK_DIR"
cat .envrc
direnv allow
eval "$(direnv export bash)"
```

## Choose the provider

Follow one complete provider procedure to establish a new VM and retained SSH access, then continue with the [common K3s procedure](docs/k3s.md#install-k3s):

- [Hetzner](docs/hetzner.md): register the project, record and create a VM with a dedicated firewall, verify its access policy and prepare root SSH.
- [Proxmox](docs/proxmox.md): register the selected host, prepare the Debian VM and routed IPv4 access, verify capacity/persistence and retain its administrator SSH access.

Each provider hands over the same recorded self-managed single-node cluster, observed IPv4 API endpoint and native-identity-bound SSH trust. Enter `$WORK_DIR/clusters/$CLUSTER_ID` (not `base/`) before common installation. The shared procedure uses no provider-derived environment fields or credentials. Provider network exposure remains provider-specific; cert-manager installation does not select an issuer or require public inbound ports.

The procedures document the stated profiles; their presence does not establish live qualification on every provider or network. Follow the selected provider's prerequisites and limits. Do not mix provider creation or removal commands.

## Register the Hetzner project

Continue with [Register the Hetzner project](docs/hetzner.md#register-the-hetzner-project). For Proxmox, use its [provider procedure](docs/proxmox.md) instead.

## Define the new cluster

Cluster definition is provider-specific: [Hetzner cluster and VM](docs/hetzner.md#define-the-new-cluster) or [Proxmox cluster and VM](docs/proxmox.md). Continue there through VM creation and access preparation; do not copy a provider's configuration into the other provider's workflow.

## Create the VM with Hetzner

See [Create the VM with Hetzner](docs/hetzner.md#create-the-vm-with-hetzner).

## Prepare SSH access

Follow the selected provider's [Hetzner SSH preparation](docs/hetzner.md#prepare-ssh-access) or [Proxmox procedure](docs/proxmox.md). Retain verified host keys bound to the native VM identity, not merely its reusable address.

## Install K3s

After the provider handoff, follow [Install K3s](docs/k3s.md#install-k3s) in cluster scope.

## Enable workstation access

See [Enable workstation access](docs/k3s.md#enable-workstation-access).

## Install certificate management

See [Install certificate management](docs/k3s.md#install-certificate-management). Issuer selection and application certificates remain separate.

## Verify the base

See [Verify the base](docs/k3s.md#verify-the-base), including retained-access resumption and application handoff.

### Retain access and continue

The [shared handoff](docs/k3s.md#retain-access-and-continue) owns retained cluster access and continuation to applications.

## Work with an existing cluster

In a fresh Bash shell with direnv enabled, enter the prepared cluster directory:

```bash
cd "$HOME/bartl/acme/acme-installation/clusters/cluster-1"
eval "$(direnv export bash)"
```

The retained cluster context is now selected; creation-shell exports are not needed.

### If your administrative address changed

Follow the selected provider's access procedure: [Hetzner public IPv4 update](docs/hetzner.md#if-your-public-ip-changed) or [Proxmox network/access administration](docs/proxmox.md). Return to cluster scope and continue below. Do not apply Hetzner firewall commands to a Proxmox cluster.

### If your public IP changed

For the existing Hetzner link, see [the provider-owned update](docs/hetzner.md#if-your-public-ip-changed). Other providers use their own network/access procedure above.

### Connect

```bash
kubectl --context "$KUBE_CONTEXT" get nodes
kubectl --context "$KUBE_CONTEXT" get svc
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1"
```

Run `exit` to return from the VM shell to the workstation before selecting another prepared cluster:

```bash
cd "$WORK_DIR/clusters/cluster-2"
eval "$(direnv export bash)"
```

Return to installation scope when finished:

```bash
cd "$WORK_DIR"
eval "$(direnv export bash)"
```

Installation scope clears the Kubernetes target. Leaving the installation restores the shell's previous environment; it does not revoke credentials.

## Follow Kubernetes events

After selecting the cluster in another terminal, run either follower. `Ctrl-c` stops the follower, not the service:

```bash
kubectl --context "$KUBE_CONTEXT" get events --all-namespaces --watch
```

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -t "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then journalctl -u k3s -f; else sudo -n journalctl -u k3s -f; fi'
```

## Remove the selected cluster

Removal destroys the selected VM's node-local application data. Complete application removal or confirm source retirement, settle backup/data retention and remove service DNS first. Do not restart a retired source just to uninstall it. Verify managed ownership, native identity and absence of other consumers using the provider's procedure; retain records until resource absence is established.

From the prepared cluster directory, inspect the recorded provider type without entering machine scope or assuming a default provider:

```bash
yq -er '.clusters[strenv(CLUSTER_ID)] | select(.management == "self-managed") |
  .nodes | select(length == 1) | keys | .[0]' "$VALUES" |
  while IFS= read -r node; do
    VM_ID="$node" yq -er '.vms[strenv(VM_ID)].provider as $provider |
      {"provider": $provider, "type": .providers[$provider].type}' "$VALUES"
  done
```

Continue only with the procedure matching that recorded type:

- `hetzner`: [Remove the selected cluster at Hetzner](docs/hetzner.md#remove-the-selected-cluster).
- `proxmox`: [Proxmox removal](docs/proxmox.md#remove-the-selected-cluster).
- Missing or any other type: stop and resolve the provider procedure; there is no Hetzner fallback.

## Context regression

With Node.js 22, Bash, direnv and Mike Farah yq on `PATH`, run `node tests/context.mjs` from this checkout. It exercises real directory activation across Hetzner and Proxmox machine, external Kubernetes and application contexts, checks stale-field clearing and refusal boundaries, and contacts no provider or cluster.

For the split documentation, run `node tests/docs.mjs` to check Bash syntax, local links and the provider-free shared procedure. Run `node tests/proxmox.mjs` for the documented image selection and record creation plus UUID/provider-error refusal in isolated command stubs. These checks contact no infrastructure and do not establish live VM qualification.

Run `node tests/dns.mjs` for the qualification DNS release gate: both authorities must confirm absence; stale records, aliases, failed queries and nonauthoritative answers must stop address release. It uses isolated command stubs and makes no DNS/API calls.

Run `node tests/reboot.mjs` for recovery beyond stale API/Pod readiness. It exercises transient exec/ingress availability and refuses permanent unavailability, an unchanged boot ID, wrong PVC data and a wrong client source without contacting infrastructure.

The [live functional qualification](docs/qualification.md) supplies the additional workload, storage, policy and guest-reboot checks. It is separate from ordinary operation and requires explicit authorization for its disruption and temporary resources.

## License

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
