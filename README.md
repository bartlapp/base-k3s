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
```

Continue at the next prompt so direnv loads the retained installation choices. Do not run the new-installation block.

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
```

<a id="register-the-hetzner-project"></a>
<a id="define-the-new-cluster"></a>
<a id="create-the-vm-with-hetzner"></a>
<a id="prepare-ssh-access"></a>

## Choose the provider

Follow one complete provider procedure to establish a new VM and retained SSH access, then continue with the [common K3s procedure](docs/k3s.md#install-k3s):

- [Hetzner](docs/hetzner.md): register the project, record and create a VM with a dedicated firewall, verify its access policy and prepare root SSH.
- [Proxmox](docs/proxmox.md): register the selected host, prepare the Debian VM and routed IPv4 access, verify capacity/persistence and retain its administrator SSH access.

Both paths retain the VM identity, IPv4 API endpoint and SSH access, then hand over to the common K3s procedure. Provider networking and removal stay with the selected provider.

New VMs use `<customer>-cNn1` as their provider name, guest hostname and initial Kubernetes node name. Choose a stable positive `N` through the new cluster key `cluster-N`; Base currently creates only node `n1` per cluster. Numbers are identities, not map positions: removing another cluster does not renumber them. If a customer has several installations, allocate noncolliding cluster numbers for new VMs. Retain the resulting name in `vms.<id>.configuration.name`; resumption uses recorded names unchanged.

<a id="enable-workstation-access"></a>
<a id="install-certificate-management"></a>
<a id="verify-the-base"></a>
<a id="retain-access-and-continue"></a>

## Install K3s

After provider preparation, follow [the common K3s procedure](docs/k3s.md#install-k3s) from cluster scope. It includes [workstation access](docs/k3s.md#enable-workstation-access), [cert-manager installation](docs/k3s.md#install-certificate-management), [verification](docs/k3s.md#verify-the-base) and [handover](docs/k3s.md#retain-access-and-continue). Applications consume configured TLS Secrets. Prepare separate [DNS-01 issuance](docs/k3s.md#prepare-dns-01-issuance) with the maintained upstream integration for deSEC or united-domains, then [each application certificate](docs/k3s.md#prepare-an-application-certificate). Independently supplied certificates remain supported.

## Work with an existing cluster

In a fresh Bash shell with direnv enabled, enter the prepared cluster directory:

```bash
cd "$HOME/bartl/acme/acme-installation/clusters/cluster-1"
```

Continue at the next prompt.

<a id="if-your-public-ip-changed"></a>

### If your administrative address changed

For Hetzner, [update the administrator IPv4 allowance](docs/hetzner.md#if-your-public-ip-changed). For Proxmox, check whether the new address is still within the admitted networks; [guest admission maintenance](docs/proxmox.md#check-and-maintain-guest-admission) owns any approved policy change. Return to cluster scope before connecting below.

### Connect

```bash
kubectl --context "$KUBE_CONTEXT" get nodes
kubectl --context "$KUBE_CONTEXT" get svc
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1"
```

Run `exit` to return from the VM shell to the workstation before selecting another prepared cluster:

```bash
cd "$WORK_DIR/clusters/cluster-2"
```

Return to installation scope when finished:

```bash
cd "$WORK_DIR"
```

Without public profiles, installation scope clears the Kubernetes target. With public profiles enabled, the installation's contexts remain available there; directory selectors supply explicit package metadata without changing the interactive context or namespace. Leaving the installation restores the shell's previous environment; it does not revoke credentials.

## Enable public Kubernetes profiles

This optional access mode uses native Kubernetes exec authentication: `pass show` decrypts the stored `ExecCredential` and returns it directly to the Kubernetes client. No credential plugin, lifecycle hook, daemon or plaintext credential cache is required. Install `pass`, `jq`, `openssl` and `shasum` in addition to the workstation prerequisites. Keep the existing `GNUPGHOME`; authorize its identity for the installation's protected store beforehand. The loader never selects a keyring or changes GPG cache policy.

A writable temporary directory is required for these nonsecret working files. An unsafe cache path is never followed; if necessary, the loader creates a separate disabled-only temporary directory, retained until temporary-directory cleanup. If even that cannot be created, `KUBECONFIG` points to the existing installation directory, which native kubectl rejects locally as a directory rather than falling back to another target.

The [workstation setup](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md) initializes a caller-owned `BARTL_SHELL_SESSION` before the normal direnv hook in each interactive Bash. Its format is the positive shell PID, a hyphen and 32 lowercase random hexadecimal characters; child commands inherit it, while each new interactive shell creates its own value. Do not assign it in `.envrc`, where direnv would reverse it on reload. For an already open Bash, initialize it once before entering the installation:

```bash
export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"
```

Set `credentials.passStore` to the installation's sibling pass-store directory name. For every participating cluster, retain its full `kubeconfig.context`, add an installation-relative `kubeconfig.profile`, and point `kubeconfig.credential.passEntry` at an encrypted `client.authentication.k8s.io/v1` `ExecCredential` JSON document. Without `profile`, that reference continues to mean a complete legacy kubeconfig. The observed API endpoint must match the profile's HTTPS server exactly. Profiles contain one context, one cluster with embedded public CA data, and one user with only `exec.command: pass`, `args: [show, <passEntry>]`, `apiVersion: client.authentication.k8s.io/v1` and `interactiveMode: Never` or `IfAvailable` (preserved unchanged). `Always` is unsupported because `pass show` does not require interactive stdin. Optional public namespace and `provideClusterInfo: false` are supported; embedded tokens, keys, file references, other exec commands and exec environment overrides are refused.

### Convert retained native access

Start in the prepared cluster directory with the current Base `.envrc` installed at the installation root. Use an existing native kubeconfig containing a token or embedded client certificate/key; external credential plugins and credential file references are not conversion inputs. This conversion does not rotate or revoke the existing credentials. Choose a new protected entry and public profile path, and retain the old access until the new path works:

```bash
set -euo pipefail
umask 077
# Choose these once; SOURCE_KUBECONFIG must be the retained original, not the terminal's generated KUBECONFIG.
SOURCE_KUBECONFIG="$CLUSTER_WORK_DIR/kubeconfig"
export EXEC_ENTRY="clusters/$CLUSTER_ID/exec-credential"
export PUBLIC_PROFILE="clusters/$CLUSTER_ID/base/access.yaml"
test "$PASSWORD_STORE_DIR" != /dev/null
test ! -e "$PASSWORD_STORE_DIR/$EXEC_ENTRY.gpg"
test ! -e "$WORK_DIR/$PUBLIC_PROFILE"
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")

# Secret values flow only from the retained input through this pipe into pass.
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$KUBE_CONTEXT" \
  config view --raw --minify -o json |
  jq -ce '
    .users[0].user |
    if (.token | type == "string" and length > 0) then {token:.token}
    elif (.["client-certificate-data"] | type == "string" and length > 0) and
         (.["client-key-data"] | type == "string" and length > 0)
    then {clientCertificateData:(.["client-certificate-data"] | @base64d),
          clientKeyData:(.["client-key-data"] | @base64d)}
    else error("Expected retained token or embedded client certificate/key") end |
    {apiVersion:"client.authentication.k8s.io/v1",kind:"ExecCredential",status:.}' |
  pass insert --multiline "$EXEC_ENTRY"

# Explicit projection writes only public connection data and the pass reference.
mkdir -p "$(dirname "$WORK_DIR/$PUBLIC_PROFILE")"
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$KUBE_CONTEXT" \
  config view --raw --minify -o json |
  jq -e --arg context "$KUBE_CONTEXT" --arg endpoint "$API_ENDPOINT" --arg entry "$EXEC_ENTRY" '
    .clusters[0].cluster as $cluster |
    select($cluster.server == $endpoint and
      ($cluster["certificate-authority-data"] | type == "string" and length > 0)) |
    {apiVersion:"v1",kind:"Config",
     clusters:[{name:$context,cluster:{server:$endpoint,
       "certificate-authority-data":$cluster["certificate-authority-data"]}}],
     contexts:[{name:$context,context:{cluster:$context,user:$context}}],
     users:[{name:$context,user:{exec:{apiVersion:"client.authentication.k8s.io/v1",
       command:"pass",args:["show",$entry],interactiveMode:"Never"}}}],
     "current-context":$context}' > "$WORK_DIR/$PUBLIC_PROFILE"

yq -i '
  .clusters[strenv(CLUSTER_ID)].kubeconfig.profile = strenv(PUBLIC_PROFILE) |
  .clusters[strenv(CLUSTER_ID)].kubeconfig.credential.passEntry = strenv(EXEC_ENTRY)
' "$VALUES"
direnv reload
```

Continue at the next prompt. Enter the installation root and choose the interactive target explicitly:

```bash
cd "$WORK_DIR"
```

At the next prompt:

```bash
kubectx                         # Native kubectx/kubens can use fzf.
kubens
kubectl get nodes
```

Require the intended cluster's nodes through the newly selected context. Only after useful access succeeds, retire old plaintext access and superseded encrypted entries under the installation's retention decision. Do not copy the generated terminal kubeconfig back into the installation profile.

### Selection, reload and failures

The root exposes every declared public profile in one writable, nonsecret `KUBECONFIG`, never merged with personal configuration. Cluster/user names in that projection are normalized to the retained full context, avoiding collisions from native `default` names. No cluster is selected initially: the deliberately missing `__base_access_disabled__` current-context makes ordinary kubectl fail locally until `kubectx` selects one. In profile mode, `load_cluster` and `load_deployment` preserve this interactive selection while still exporting `KUBE_CONTEXT`, namespace and other metadata for explicit package commands. Legacy-only installations keep their previous directory-selected kubeconfig behavior; in a mixed installation only declared public profiles enter the interactive file.

The internal disabled-context name `__base_access_disabled__` is reserved and cannot be a retained cluster context.

Each shell owns one disposable, writable public kubeconfig under `${TMPDIR:-/tmp}/base-k3s-<uid>/session-<BARTL_SHELL_SESSION>/`. The retained installation profiles and encrypted pass entries are the authoritative access inputs, not this generated working copy. Context and namespace survive subdirectory changes and unchanged reloads. Changing the installation or its projected public inputs resets selection. Exiting and re-entering the same unchanged installation in the same shell can retain selection; native direnv does not provide an exit callback to reset it.

Later activations collect only same-user slots with a valid token, matching owner marker and known regular non-symlink files, and only when native `kill -0` confirms that the owner PID no longer exists. Live PIDs, permission failures, uncertain observations, unexpected contents and symlinks are left alone; age never authorizes removal. A reused PID conservatively delays collection, while the random nonce prevents a new shell from reusing its predecessor's selection. There is no shell-exit cleanup hook; temporary-directory cleanup can also remove these nonsecret working copies.

On activation the loader validates every public profile and decrypts every referenced ExecCredential without printing or writing it. `PASSWORD_STORE_DIR` is bound explicitly to the installation's sibling store in each generated exec environment. A malformed record, invalid profile, missing pass/entry or denied decryption invalidates the shell's old access file, clears command metadata and publishes a disabled configuration with a visible error. A missing, invalid or no-longer-live caller token also disables profile access; `.envrc` never invents a replacement. It deliberately does not fail `.envrc`: direnv would otherwise restore the pre-installation Kubernetes target. Ordinary kubectl then fails locally on the missing named context, not against `localhost:8080`. Correct the input or unlock the inherited identity and run `direnv reload`; access is validated again. Other shells are unaffected. SSH remains independent: the selected installation's readable reviewed root `ssh.config` is exported as `BARTL_SSH_CONFIG` even when Kubernetes or pass validation fails, so existing-agent access does not require pass. If that file is absent, the variable is unset; there is no previous-installation SSH fallback.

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
yq '.clusters[strenv(CLUSTER_ID)].nodes | keys' "$VALUES"
yq '.vms | map_values(.provider)' "$VALUES"
yq '.providers | map_values(.type)' "$VALUES"
```

Continue only with the procedure matching that recorded type:

- `hetzner`: [Remove the selected cluster at Hetzner](docs/hetzner.md#remove-the-selected-cluster).
- `proxmox`: [Proxmox removal](docs/proxmox.md#remove-the-selected-cluster).
- Missing or any other type: stop and resolve the provider procedure; there is no Hetzner fallback.

## Context regression

With Node.js 22, Bash, direnv and Mike Farah yq on `PATH`, run `node tests/context.mjs` from this checkout. It exercises real directory activation across Hetzner and Proxmox machine, external Kubernetes and application contexts, checks stale-field clearing and refusal boundaries, and contacts no provider or cluster.

Run `node tests/docs.mjs` for Bash syntax, local links and the provider-free shared procedure. Run `node tests/proxmox.mjs` for image/record transformations, native VM command arguments, checksum failure, guest-policy rendering and scoped record removal. These isolated checks contact no infrastructure.

Run `node tests/naming.mjs` for both providers' customer-prefixed names, later cluster numbers, unchanged retained names, guest-hostname checks and the explicit K3s node-name argument. It executes the recipe transformations and stubbed hostname handoffs without infrastructure access.

Run `node tests/profiles.mjs` for public profile projection, synthetic pass/ExecCredential validation, real two-interactive-shell direnv isolation, native kubectx/kubens mutation and subdirectory/reload persistence, missing-token and fail-closed kubectl refusal, and conservative live/orphan-slot collection. It needs the tools above, native kubectl, kubectx and kubens, but contacts no service and uses no real credentials.

## License

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
