# K3s base

An example base for Bartlized services: independent single-node K3s clusters on Hetzner or Proxmox, each running on a Debian 13 amd64 VM with Traefik, node-local storage, NetworkPolicy and cert-manager. Each pass through this recipe adds one cluster to the installation.

This repository contains the maintained public recipe and context tools. Keep actual installation records, protected inputs, internal operating decisions and raw qualification output outside the product repository. Historical private repositories remain archives, not parallel maintained versions.

For changes to this recipe or its context tools, start at [repository instructions](AGENTS.md). The shared [operator-procedure and qualification standard](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#deliver-a-usable-package) governs Base's infrastructure procedures as well as the application handoffs.

- [Prerequisites](#prerequisites)
- [Create a cluster](#get-the-base-recipe)
- [Daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation)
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
export BASE_DOMAIN=lab.example.org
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

After provider preparation, follow [the common K3s procedure](docs/k3s.md#install-k3s) from cluster scope. It includes [workstation access](docs/k3s.md#enable-workstation-access), [cert-manager installation](docs/k3s.md#install-certificate-management), [verification](docs/k3s.md#verify-the-base) and [handover](docs/k3s.md#retain-access-and-continue). Applications consume configured TLS Secrets. Prepare separate [DNS-01 issuance](docs/k3s.md#prepare-dns-01-issuance) through hosting.de and the upstream lego webhook with restricted rendered RBAC, then [each application certificate](docs/k3s.md#prepare-an-application-certificate). Independently supplied certificates remain supported.

## Reconstruct working selectors

For a fresh checkout, retain the reviewed root `.envrc` as executable delivery code and `installation.yaml` as configuration authority. Enter the root and wait for activation; public SSH/trust and per-shell Kubernetes configuration derive there. If cluster/base/deployment selectors were not retained, prepare them from the record below before using those directories. This creates only local selectors, not infrastructure. Do not ignore the root `.envrc` in Git.

The root `.envrc` supplies `load_cluster` and `load_deployment`. Cluster selectors source the root and select a cluster key; deployment selectors source their cluster selector and select a deployment key. The loader validates membership and directory identity, then exports `CLUSTER_ID`, `KUBE_CONTEXT`, `DEPLOYMENT`, `INSTANCE`, `NS`, `RELEASE`, `PACKAGE`, `PACKAGE_VERSION`, `CHART_REF`, `INSTALL_DIR` and `CHART`. Returning to cluster scope clears deployment metadata; installation scope clears package cluster metadata. Public-profile interactive context and namespace are independent of these explicit command targets.

After successful deployment activation, the loader shows the matching recorded-version README: Bartl's `oci://ghcr.io/bartlapp/<repository>` convention maps to `https://github.com/bartlapp/<repository>/blob/v<version>/README.md`. Other chart sources hand off to their owning artifact documentation without an inferred URL. The message neither downloads nor opens anything and does not change interactive context or namespace selection.

Select one recorded cluster; commands refuse existing selectors instead of overwriting local work:

```bash
set -euo pipefail
export CLUSTER_ID=cluster-1
yq -e '.clusters[strenv(CLUSTER_ID)] != null' "$VALUES" >/dev/null
CLUSTER_DIRECTORY="$WORK_DIR/clusters/$CLUSTER_ID"
test ! -L "$WORK_DIR/clusters" && test ! -L "$CLUSTER_DIRECTORY" || exit 1
mkdir -p "$CLUSTER_DIRECTORY"
test ! -e "$CLUSTER_DIRECTORY/.envrc" && test ! -L "$CLUSTER_DIRECTORY/.envrc" || exit 1
printf 'source_env ../../.envrc\nload_cluster "${PWD##*/}"\n' > "$CLUSTER_DIRECTORY/.envrc"
cat "$CLUSTER_DIRECTORY/.envrc"
direnv allow "$CLUSTER_DIRECTORY"
```

For Base's supported self-managed single-node machine scope, derive the provider selector without assuming Hetzner:

```bash
export SELECTOR_VM SELECTOR_PROVIDER
SELECTOR_VM=$(yq -er '.clusters[strenv(CLUSTER_ID)] | select(.management == "self-managed") |
  .nodes | select(length == 1) | keys | .[0]' "$VALUES")
SELECTOR_PROVIDER=$(yq -er '.vms[strenv(SELECTOR_VM)].provider' "$VALUES")
SELECTOR_TYPE=$(yq -er '.providers[strenv(SELECTOR_PROVIDER)].type' "$VALUES")
case "$SELECTOR_TYPE" in hetzner|proxmox) ;; *) printf 'No Base machine procedure for this provider\n' >&2; exit 1 ;; esac
test ! -L "$CLUSTER_DIRECTORY/base" || exit 1
mkdir -p "$CLUSTER_DIRECTORY/base"
test ! -e "$CLUSTER_DIRECTORY/base/.envrc" && test ! -L "$CLUSTER_DIRECTORY/base/.envrc" || exit 1
printf 'source_env ../.envrc\nload_%s\n' "$SELECTOR_TYPE" > "$CLUSTER_DIRECTORY/base/.envrc"
cat "$CLUSTER_DIRECTORY/base/.envrc"
direnv allow "$CLUSTER_DIRECTORY/base"
```

Skip machine scope for externally supplied/provider-managed cluster access. For each recorded application deployment, select its ID and derive the ordinary or nested replacement selector:

```bash
export DEPLOYMENT=forgejo
export SELECTOR_CLUSTER SELECTOR_INSTANCE
SELECTOR_CLUSTER=$(yq -er '.deployments[strenv(DEPLOYMENT)].cluster' "$VALUES")
SELECTOR_INSTANCE=$(yq -er '.deployments[strenv(DEPLOYMENT)].instance' "$VALUES")
test "$SELECTOR_CLUSTER" = "$CLUSTER_ID"
SELECTOR_DIRECTORY="$CLUSTER_DIRECTORY/applications/$SELECTOR_INSTANCE"
test ! -L "$CLUSTER_DIRECTORY/applications" && test ! -L "$SELECTOR_DIRECTORY" || exit 1
SELECTOR_SOURCE=../../.envrc
if [ "$DEPLOYMENT" != "$SELECTOR_INSTANCE" ]; then
  test ! -L "$SELECTOR_DIRECTORY/deployments" || exit 1
  SELECTOR_DIRECTORY="$SELECTOR_DIRECTORY/deployments/$DEPLOYMENT"
  SELECTOR_SOURCE=../../../../.envrc
fi
test ! -L "$SELECTOR_DIRECTORY" || exit 1
mkdir -p "$SELECTOR_DIRECTORY"
test ! -e "$SELECTOR_DIRECTORY/.envrc" && test ! -L "$SELECTOR_DIRECTORY/.envrc" || exit 1
printf 'source_env %s\nload_deployment %s\n' "$SELECTOR_SOURCE" "$DEPLOYMENT" > "$SELECTOR_DIRECTORY/.envrc"
cat "$SELECTOR_DIRECTORY/.envrc"
direnv allow "$SELECTOR_DIRECTORY"
```

Enter the selected directory and wait for the next prompt. Follow the displayed package instructions with its retained `KUBE_CONTEXT`, deployment and namespace. Keep generated selectors rebuildable or retain their reviewed code; their paths and selections must continue to derive from the inventory. No native file supplies missing configuration.

## Work with an existing cluster

Use the Operator manual's [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation) for interactive Kubernetes and native SSH, or [service operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#work-with-a-service) for application work. This recipe owns provider maintenance, selector reconstruction and access preparation below; do not repeat provisioning to resume an installation.

Once the workstation is prepared, use ordinary `cd` and the normal direnv prompt hook. The installation loader replaces inherited Kubernetes/password-store access and clears native Helm/Kubernetes target and authentication overrides, including kubectl preferences that can inject flags. It leaves the selected GPG identity, SSH agent and native operation preferences unchanged; Helm registry/cache configuration remains available for artifact acquisition. Leaving the installation restores the caller's environment.

<a id="if-your-public-ip-changed"></a>

### If your administrative address changed

For Hetzner, [update the administrator IPv4 allowance](docs/hetzner.md#if-your-public-ip-changed). For Proxmox, check whether the new address is still within the admitted networks; [guest admission maintenance](docs/proxmox.md#check-and-maintain-guest-admission) owns any approved policy change.

### Machine administration

Select the recorded cluster's `base/` directory for provider administration, then wait for the next prompt. Its selector calls `load_hetzner` or `load_proxmox`; Hetzner scope binds [only the selected provider's credentials](docs/hetzner.md#selected-provider-access), while Proxmox scope selects the retained node, SSH config/host and observed VMID. Return to cluster scope for the common K3s procedure. Native explicit SSH remains available without the workstation's global alias Include:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1"
```

Run `exit` in the VM shell to return to the workstation before changing scope.

## Enable public Kubernetes profiles

This optional access mode uses native Kubernetes exec authentication: `pass show` decrypts the stored `ExecCredential` and returns it directly to the Kubernetes client. No credential plugin, lifecycle hook, daemon or plaintext credential cache is required. Install `pass`, `jq`, `openssl` and `shasum` in addition to the workstation prerequisites. Keep the existing `GNUPGHOME`; authorize its identity for the installation's protected store beforehand. The loader never selects a keyring or changes GPG cache policy.

A writable temporary directory is required for these nonsecret working files. An unsafe cache path is never followed; if necessary, the loader creates a separate disabled-only temporary directory, retained until temporary-directory cleanup. If even that cannot be created, `KUBECONFIG` points to the existing installation directory, which native kubectl rejects locally as a directory rather than falling back to another target.

The [workstation setup](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md) initializes a caller-owned `BARTL_SHELL_SESSION` before the normal direnv hook in each interactive Bash. Its format is the positive shell PID, a hyphen and 32 lowercase random hexadecimal characters; child commands inherit it, while each new interactive shell creates its own value. Do not assign it in `.envrc`, where direnv would reverse it on reload. For an already open Bash, initialize it once before entering the installation:

```bash
export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"
```

Set `credentials.passStore` to the installation's sibling pass-store directory name. For every participating cluster, retain its full `kubeconfig.context`, `observed.api.endpoint`, inline `kubeconfig.access.certificateAuthorityData` (base64 PEM certificates), optional `access.namespace` and `access.interactiveMode` (`Never` by default, or `IfAvailable`), and `kubeconfig.credential.passEntry` naming encrypted `client.authentication.k8s.io/v1` `ExecCredential` JSON. `Always` is unsupported. Inline `access` and `credential.passEntry` are a required pair for pass-backed access. Public inputs live directly in `installation.yaml`. A context-only record is valid before bootstrap or for an independently supplied native kubeconfig at `clusters/<id>/base/kubeconfig`.

A supplied native file must already have a selected context and server; the loader never modifies it. Before bootstrap, with missing/incomplete native access, or before choosing a public profile, native clients receive an explicit disabled context rather than `/dev/null`, which would permit client-go's default-target fallback.

### Retain first or existing native access

Use this after [first workstation access](docs/k3s.md#enable-workstation-access) or the Operator manual's [supplied-cluster handoff](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#use-supplied-cluster-access) for a new two-store installation. Use the prepared workstation and start in the prepared cluster directory with the current Base `.envrc` installed at the installation root. Prepare/select the approved encrypted sibling store through the [operating-identity procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#select-the-operating-identity) before inserting anything. Keep the workstation's existing `BARTL_SHELL_SESSION`; access conversion does not initialize or reset it. Verify the store's existing recipients against the intended access grant; this procedure does not initialize a store, change recipients or rotate credentials. Use the protected working kubeconfig containing a token or certificate/key; native flattening embeds referenced CA/certificate/key files. Unsupported plugin-only authentication, impersonation, proxy and TLS overrides stop before inserting credentials or changing the record. Request supported access from the administrator; there is no plugin adapter. A complete independently supplied native kubeconfig remains an alternative without `pass`.

```bash
set +x
set -euo pipefail
umask 077
# SOURCE_KUBECONFIG is the protected working copy, never the terminal's generated KUBECONFIG or the supplied original.
SOURCE_KUBECONFIG="$CLUSTER_WORK_DIR/kubeconfig"
export EXEC_ENTRY="clusters/$CLUSTER_ID/exec-credential"
test "$PASSWORD_STORE_DIR" != /dev/null
test ! -e "$PASSWORD_STORE_DIR/$EXEC_ENTRY.gpg"
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")

# Validate all retained semantics before storing anything. Only public data leaves this pipe.
export PUBLIC_ACCESS
PUBLIC_ACCESS=$(kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$KUBE_CONTEXT" \
  config view --raw --flatten --minify -o json |
  jq -ce --arg endpoint "$API_ENDPOINT" '
    . as $config | .clusters[0].cluster as $cluster | .users[0].user as $user |
    select($cluster.server == $endpoint and ($endpoint | startswith("https://"))) |
    select(($cluster | keys - ["server","certificate-authority-data"] | length) == 0) |
    select($cluster["certificate-authority-data"] | type == "string" and length > 0) |
    select(($user | keys - ["token","client-certificate-data","client-key-data"] | length) == 0) |
    select(($user | has("client-certificate-data")) == ($user | has("client-key-data"))) |
    select(($user.token | type == "string" and length > 0) or
      (($user["client-certificate-data"] | type == "string" and length > 0) and
       ($user["client-key-data"] | type == "string" and length > 0))) |
    {certificateAuthorityData:$cluster["certificate-authority-data"],interactiveMode:"Never"} +
    (if $config.contexts[0].context.namespace then
      {namespace:$config.contexts[0].context.namespace} else {} end)')

# Secret values flow only from the retained input through this pipe into pass.
kubectl --kubeconfig "$SOURCE_KUBECONFIG" --context "$KUBE_CONTEXT" \
  config view --raw --flatten --minify -o json |
  jq -ce '
    .users[0].user |
    (if (.token | type == "string" and length > 0) then {token:.token} else {} end) +
    (if (.["client-certificate-data"] | type == "string" and length > 0) and
        (.["client-key-data"] | type == "string" and length > 0)
     then {clientCertificateData:(.["client-certificate-data"] | @base64d),
           clientKeyData:(.["client-key-data"] | @base64d)} else {} end) |
    {apiVersion:"client.authentication.k8s.io/v1",kind:"ExecCredential",status:.}' |
  pass insert --multiline "$EXEC_ENTRY"

# Retain public CA/namespace choices directly in the authoritative record.
yq -i '
  .clusters[strenv(CLUSTER_ID)].kubeconfig.access = (strenv(PUBLIC_ACCESS) | from_json) |
  .clusters[strenv(CLUSTER_ID)].kubeconfig.credential = {"passEntry":strenv(EXEC_ENTRY)}
' "$VALUES"
unset PUBLIC_ACCESS
direnv reload
```

Continue at the next prompt, then follow [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation) from installation root. Require the intended cluster's nodes through the newly selected context. Only after that check, remove the now-unneeded first-access plaintext kubeconfig (`rm -- "$SOURCE_KUBECONFIG"`); it is not a third authority. Do not copy the generated terminal kubeconfig back into the installation. On resumption reuse the retained access inputs and encrypted ExecCredential, not this preparation procedure.

### Selection, reload and failures

The root exposes every declared inline public access record in one writable, nonsecret `KUBECONFIG`, never merged with personal configuration. Cluster/user names in that projection are the retained full context, avoiding collisions from native `default` names. No cluster is selected initially: the deliberately missing `__base_access_disabled__` current-context makes ordinary kubectl fail locally until `kubectx` selects one. In this mode, `load_cluster` and `load_deployment` preserve this interactive selection while still exporting `KUBE_CONTEXT`, namespace and other metadata for explicit package commands. Context-only installations use their independently supplied native files at cluster scope; before bootstrap, those files do not yet exist.

The internal disabled-context name `__base_access_disabled__` is reserved and cannot be a retained cluster context.

Each shell owns one disposable, writable public kubeconfig under `${TMPDIR:-/tmp}/base-k3s-<uid>/session-<BARTL_SHELL_SESSION>/`. The inline installation access inputs and encrypted pass entries are authoritative, not this generated working copy. Context and namespace survive subdirectory changes and unchanged reloads. Changing the installation or its projected public inputs resets selection. Exiting and re-entering the same unchanged installation in the same shell can retain selection; native direnv does not provide an exit callback to reset it.

Later activations collect only same-user slots with a valid token, matching owner marker and known regular non-symlink files, and only when native `kill -0` confirms that the owner PID no longer exists. Live PIDs, permission failures, uncertain observations, unexpected contents and symlinks are left alone; age never authorizes removal. A reused PID conservatively delays collection, while the random nonce prevents a new shell from reusing its predecessor's selection. There is no shell-exit cleanup hook; temporary-directory cleanup can also remove these nonsecret working copies.

On activation the loader validates inline public access and decrypts every referenced ExecCredential without printing or writing it. `PASSWORD_STORE_DIR` is bound explicitly to the installation's sibling store in each generated exec environment. A malformed record, invalid public access, missing pass/entry or denied decryption invalidates the shell's working access file, clears command metadata and publishes a disabled configuration with a visible error. A missing, invalid or no-longer-live caller token also disables public access; `.envrc` never invents a replacement. It deliberately does not fail `.envrc`: direnv would otherwise restore the pre-installation Kubernetes target. Ordinary kubectl then fails locally on the missing named context, not against `localhost:8080`. Correct the input or unlock the inherited identity and run `direnv reload`; access is validated again. Other shells are unaffected. SSH remains independent: the selected installation's readable reviewed root `ssh.config` is exported as `BARTL_SSH_CONFIG` even when Kubernetes or pass validation fails, so existing-agent access does not require pass. If that file is absent, the variable is unset; there is no previous-installation SSH fallback.

### Native SSH and public trust

Retain public authentication identities and endpoint connection metadata in `installation.yaml`. `sshAccess.identities.<name>` contains `publicKey` and installation-relative `publicKeyFile`; optional `privateKeyFile` selects an independently retained local key. Omit it for an existing authorized SSH agent: native `IdentityFile` points to the generated public key with `IdentitiesOnly yes`. No key is created or copied.

Each `sshAccess.endpoints.<name>` explicitly selects `owner: {kind: provider|vm, id: ...}`, `aliases`, `host`, `user`, optional `port`, `identity` and installation-relative `configFile`. Keep guest aliases such as `c1n1` and `cluster-1-node1` on the same endpoint. Use `clusters/<cluster>/base/ssh.config` for guest configs so package procedures keep their normal `-F "$CLUSTER_WORK_DIR/ssh.config"` interface. Provider administration uses its explicitly selected endpoint/config, never guessed DNS.

The root alias projection uses native conditional bindings such as the following. Actual addresses, login and identity paths derive from the retained endpoint, not these illustrative values:

```sshconfig
Match originalhost c1n1 exec "test \"$BARTL_SSH_CONFIG\" = \"/home/operator/bartl/acme/acme-installation/ssh.config\""
    HostName 192.0.2.10
    User debian
    IdentityFile /home/operator/bartl/acme/acme-installation/administrator.pub
    IdentitiesOnly yes
    AddKeysToAgent no
    StrictHostKeyChecking ask
    ProxyCommand none
Match all
```

Each alias's `ProxyCommand none` precedes the workstation fallback; `Match all` ends its conditional scope.

Activation derives public authentication key files, endpoint configs and installation-scoped VM bindings in root `ssh.config`, independently of pass decryption. Keep the workstation's explicitly reviewed Include and final alias fallback from the [native SSH setup](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#native-installation-ssh); `BARTL_SSH_CONFIG` selects this installation's root file. Provider endpoints are available only through their explicit native `-F` config, not global aliases. SSH therefore remains available when Kubernetes authentication is refused. Generated configs use `StrictHostKeyChecking ask` and normal OpenSSH known-hosts defaults, including the operator's `~/.ssh/known_hosts`. Follow the linked Operator manual's global TOFU procedure for interactive first contact after matching the intended endpoint and resource. Subsequent changed-key protection remains in force. Do not retain host keys in inventory, export extra copies, override known-hosts files or pin host-key algorithms. Batch checks use `BatchMode=yes` and `StrictHostKeyChecking=yes` after this interactive bootstrap.

`certificateAuthorities.<name>` retains certificate-only PEM bundles and relative `files` destinations. Activation derives these public files without secret retrieval; it does not generate application SSH trust files. Application SSH uses the same normal OpenSSH first-connection procedure. Ignore generated paths in installation Git; deleting them and reloading must reconstruct the same native inputs. Retain the reviewed root `.envrc` as executable code; configuration and observed results belong in the record. Native files and derived selectors are rebuildable working copies, not another authority.

### Retain guest SSH connection inputs

After matching the provider resource and completing interactive SSH first contact, retain the authentication identity and endpoint metadata before continuing to K3s. From that cluster's `base/` directory, set `SSH_USER` to the provider's root/debian account. `HOST`, `CLUSTER_ID` and `VM_ID` are the selected provider inputs; `SSH_PUBLIC_KEY_FILE` must contain the one approved administrator public key. For agent-only operation, supply only that key from the existing authorized agent, never every `ssh-add -L` entry. Choose an unused identity name, or verify its existing public key is identical:

```bash
set -euo pipefail
export SSH_IDENTITY=administrator
export HOST SSH_USER
export SSH_PUBLIC_KEY
SSH_PUBLIC_KEY=$(cat "$SSH_PUBLIC_KEY_FILE")
EXISTING_KEY=$(yq -r '.sshAccess.identities[strenv(SSH_IDENTITY)].publicKey // ""' "$VALUES")
test -z "$EXISTING_KEY" || test "$EXISTING_KEY" = "$SSH_PUBLIC_KEY"
export SSH_PRIVATE_KEY_FILE=
if [ "$SSH_IDENTITY_FILE" != "$SSH_PUBLIC_KEY_FILE" ]; then
  [[ "$SSH_IDENTITY_FILE" == /* ]] && test -f "$SSH_IDENTITY_FILE"
  export SSH_PRIVATE_KEY_FILE="$SSH_IDENTITY_FILE"
fi
yq -e '.sshAccess.endpoints[strenv(VM_ID)] == null' "$VALUES" >/dev/null
yq -i '
  .sshAccess.identities[strenv(SSH_IDENTITY)] |= ((. // {}) + {
    "publicKey":strenv(SSH_PUBLIC_KEY), "publicKeyFile":(.publicKeyFile // "administrator.pub")}) |
  .sshAccess.endpoints[strenv(VM_ID)] = {
    "owner":{"kind":"vm","id":strenv(VM_ID)},
    "aliases":[(strenv(CLUSTER_ID) + "-node1"), ("c" + (strenv(CLUSTER_ID) | sub("^cluster-"; "")) + "n1")],
    "host":strenv(HOST), "user":strenv(SSH_USER), "identity":strenv(SSH_IDENTITY),
    "configFile":("clusters/" + strenv(CLUSTER_ID) + "/base/ssh.config")
  }' "$VALUES"
if [ -n "$SSH_PRIVATE_KEY_FILE" ]; then
  yq -i '.sshAccess.identities[strenv(SSH_IDENTITY)].privateKeyFile = strenv(SSH_PRIVATE_KEY_FILE)' "$VALUES"
fi
unset SSH_PUBLIC_KEY SSH_PRIVATE_KEY_FILE
direnv reload
```

At the next prompt, verify the generated `ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s` equals the retained VM name. The procedure retains only an existing absolute private-key reference when the initial native config used it; agent-only operation keeps its public-key selector. Never copy a private key into the installation. Ignore `administrator.pub`, root `ssh.config` and the recorded endpoint configs in installation Git. Provider administration can use the same typed identity and a separate `owner: {kind: provider, id: ...}` endpoint: record its exact host/user/aliases, then point the existing provider `credentials.file` at that generated native config. Host trust stays in the operator's normal `~/.ssh/known_hosts`, not the installation.

## Follow Kubernetes events

After selecting the cluster in another terminal, run either follower. `Ctrl-c` stops the follower, not the service:

```bash
kubectl --context "$KUBE_CONTEXT" get events --all-namespaces --watch
```

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -t "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then journalctl -u k3s -f; else sudo -n journalctl -u k3s -f; fi'
```

## Remove unused service DNS assignments

Use this from the calling package's removal procedure with its selected hostname and the existing authorization for its service-DNS provider. It also applies to standalone packages and supplied clusters; Base VM metadata is not required. In an installation record, inspect `.dns.provider` and its `.providers` entry and reuse the retained binding. This is service routing, not the separate certificate-runtime credential. Do not create a provider binding or cleanup record just to remove DNS.

Set `DNS_HOST` from the package's retained hostname, `DNS_ZONE` from the authorized zone and `DNS_TYPE`/`DNS_RETIRED_VALUE` from the exact assignment being retired. Repeat only for other selected assignments, such as a separate SSH hostname. Before changing anything, inspect the current authoritative and public answers:

```bash
set -euo pipefail
: "${DNS_HOST:?Use the selected service hostname}"
: "${DNS_ZONE:?Use its authorized DNS zone}"
: "${DNS_TYPE:?Select the retired record type: A, AAAA or CNAME}"
: "${DNS_RETIRED_VALUE:?Use the exact retired record value}"
case "$DNS_TYPE" in A|AAAA|CNAME) ;; *) exit 1 ;; esac
DNS_SERVERS=$(dig +short "$DNS_ZONE" NS)
test -n "$DNS_SERVERS"
for server in $DNS_SERVERS; do
  dig @"$server" "$DNS_HOST" "$DNS_TYPE" +norecurse +noall +comments +answer
done
for resolver in 1.1.1.1 8.8.8.8; do
  dig @"$resolver" "$DNS_HOST" "$DNS_TYPE" +noall +comments +answer
done
```

Use the selected provider's native DNS console or record-management API with the existing service-DNS authorization; no browser login is required for API-based operation. For hosting.de, follow its [native zone-record update procedure](https://www.hosting.de/api/#updating-records-in-a-zone). Select the existing `DNS_ZONE`, then locate the exact `DNS_HOST`, `DNS_TYPE` and `DNS_RETIRED_VALUE` in its record details. Confirm this assignment belongs to the retired service and is no longer needed by its finalization or any surviving consumer. If ownership or current use is unclear, stop. A matching hostname alone does not authorize deletion.

If the hostname now routes to a replacement, preserve its replacement values and TTL. If the retired value has already been replaced or removed, make no change. Otherwise remove only that retired value/record and submit the change through the provider's native console or API. For a multi-value RRset, keep its other values; do not delete the whole RRset unless every value is selected and authorized for removal. Do not delete the zone, unrelated records, challenge TXT values or provider credentials here.

Repeat the DNS command block after the provider confirms the change. Require successful authoritative answers from every server, and public recursive answers, without the retired assignment and with any replacement/borrowed values intact. Cached recursive answers may persist for the previous TTL; allow them to expire and repeat rather than changing resolvers to evade the check. A DNS error or empty failed lookup is not absence.

Return to the calling package's remaining cleanup with the selected retired assignments absent and surviving routes unchanged. For certificate retirement continue at [Remove application certificate](docs/k3s.md#remove-application-certificate); for authorized infrastructure disposal continue at [Remove the selected cluster](#remove-the-selected-cluster).

## Remove the selected cluster

Removal destroys the selected VM's node-local application data. Complete the owning package's removal procedure ([Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md#removal), [Forgejo](https://github.com/bartlapp/bartl-forgejo/blob/main/README.md#remove-the-release), [Paperless](https://github.com/bartlapp/bartl-paperless/blob/main/README.md#remove-the-release) or [Restic](https://github.com/bartlapp/bartl-restic/blob/main/README.md#supported-uninstall)), or confirm source retirement. Keep controllers and any backup/DNS access needed by finalization available until that procedure completes. Do not restart a retired source just to uninstall it. Settle backup/data retention and complete [selected service-DNS cleanup](#remove-unused-service-dns-assignments), preserving assignments now serving a replacement.

Before removing the VM or its addresses, complete [application certificate cleanup](docs/k3s.md#remove-application-certificate) for its retired certificate consumers. Return here only after the relevant Challenges have finalized (or their source is permanently retired) and their TXT values are absent at the authoritative servers and through public recursion. Keep cert-manager, the DNS webhook, issuer/account and runtime credentials available until cleanup completes on a live cluster. A cluster being destroyed needs no separate cert-manager/webhook uninstall. Shared encrypted DNS credentials and backup history are not cluster-local resources and are not deleted by this procedure.

Then verify managed ownership, native identity and absence of other consumers using the provider's procedure; retain records until resource absence is established.

From the prepared cluster directory, inspect the recorded provider type without entering machine scope or assuming a default provider:

```bash
yq -e '.clusters[strenv(CLUSTER_ID)] |
  .management == "self-managed" and .ownership == "managed"' "$VALUES" >/dev/null || exit 1
yq '.clusters[strenv(CLUSTER_ID)].nodes | keys' "$VALUES"
yq '.vms | map_values(.provider)' "$VALUES"
yq '.providers | map_values(.type)' "$VALUES"
```

Access-only `management: external` targets have no Base infrastructure to remove. The external administrator owns that operation; do not enter either provider procedure. Otherwise continue only with the procedure matching the recorded type:

- `hetzner`: [Remove the selected cluster at Hetzner](docs/hetzner.md#remove-the-selected-cluster).
- `proxmox`: [Proxmox removal](docs/proxmox.md#remove-the-selected-cluster).
- Missing or any other type: stop and resolve the provider procedure; there is no Hetzner fallback.

## Context regression

With Node.js 22, Bash, direnv and Mike Farah yq on `PATH`, run `node tests/context.mjs` from this checkout. It exercises real directory activation across Hetzner and Proxmox machine, external Kubernetes and application contexts, checks stale-field clearing and refusal boundaries, and contacts no provider or cluster.

Run `node tests/docs.mjs` for Bash syntax, local links and the provider-free shared procedure. Run `node tests/proxmox.mjs` for image/record transformations, native VM command arguments, checksum failure, guest-policy rendering and scoped record removal. These isolated checks contact no infrastructure.

Run `node tests/inventory.mjs` for native DNS01 issuer/webhook and PVC rendering from typed inventory, including refusal of absent selections. `tests/profiles.mjs` also exercises inline access, independent SSH projection with denied decryption, rebuildable service trust and a public CA bundle larger than a command-line argument.

Run `node tests/naming.mjs` for both providers' customer-prefixed names, later cluster numbers, unchanged retained names, guest-hostname checks and the explicit K3s node-name argument. It executes the recipe transformations and stubbed hostname handoffs without infrastructure access.

Run `node tests/profiles.mjs` for public profile projection, synthetic pass/ExecCredential validation, real two-interactive-shell direnv isolation, native kubectx/kubens mutation and subdirectory/reload persistence, inherited target isolation, selected-provider credential scope/reload/failure, fail-closed kubectl refusal, and conservative live/orphan-slot collection. It additionally needs native kubectl, kubectx, kubens, Helm, hcloud, jq and OpenSSL. Kubernetes/Helm authentication is exercised against an isolated localhost TLS fixture with synthetic credentials; SSH effective configuration is inspected without connecting. These checks use no live infrastructure, personal configuration changes or real credentials.

## License

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
