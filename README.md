# K3s base

An example base for Bartlized services: independent single-node K3s clusters on Hetzner or Proxmox, each running on a Debian 13 amd64 VM with Traefik, node-local storage, NetworkPolicy and cert-manager. Each pass through this recipe adds one cluster to the installation.

Keep actual installation records, protected inputs and raw qualification output outside this product repository.

For changes to the recipe or context tools, start at [repository instructions](AGENTS.md).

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
printf '/ssh.config\n/known_hosts\n' >> "$WORK_DIR/.gitignore"
cd "$WORK_DIR"
cat .envrc
direnv allow
```

## Choose the provider

Follow one complete provider procedure to establish a new VM and retained SSH access, then continue with the [common K3s procedure](docs/k3s.md#install-k3s):

- [Hetzner](docs/hetzner.md): register the project, record and create a VM with a dedicated firewall, verify its access policy and prepare root SSH.
- [Proxmox](docs/proxmox.md): register the selected host, prepare the Debian VM and routed IPv4 access, verify capacity/persistence and retain its administrator SSH access.

Both paths retain the VM identity, IPv4 API endpoint and SSH access, then hand over to the common K3s procedure. Provider networking and removal stay with the selected provider.

New VMs use `<customer>-cNn1` as their provider name, guest hostname and initial Kubernetes node name. Choose a stable positive `N` through the new cluster key `cluster-N`; Base currently creates only node `n1` per cluster. Numbers are identities, not map positions: removing another cluster does not renumber them. If a customer has several installations, allocate noncolliding cluster numbers for new VMs. Retain the resulting name in `vms.<id>.configuration.name`; resumption uses recorded names unchanged.

## Install K3s

After provider preparation, follow [the common K3s procedure](docs/k3s.md#install-k3s) from cluster scope. It includes [workstation access](docs/k3s.md#enable-workstation-access), [cert-manager installation](docs/k3s.md#install-certificate-management), [verification](docs/k3s.md#verify-the-base) and [handover](docs/k3s.md#retain-access-and-continue). Applications consume configured TLS Secrets. Prepare separate [DNS-01 issuance](docs/k3s.md#prepare-dns-01-issuance) through hosting.de and the upstream lego webhook with restricted rendered RBAC, then [each application certificate](docs/k3s.md#prepare-an-application-certificate). Independently supplied certificates remain supported.

## Reconstruct direnv context files

For a fresh checkout, retain the reviewed root `.envrc` as executable delivery code and `installation.yaml` as configuration authority. Enter the root and wait for activation; SSH configuration, public TLS trust and per-shell Kubernetes configuration derive there. OpenSSH's local `known_hosts` is preserved, not reconstructed. If cluster/administration/deployment context files were not retained, prepare them from the record below before using those directories. This creates only local context files, not infrastructure. Do not ignore the root `.envrc` in Git.

Direnv context files (`.envrc`) activate the installation, cluster, administration or deployment context when entering a directory. The root `.envrc` implements loading; the smaller context files invoke it and select the relevant context. Deployment context files additionally select the recorded package, namespace and release. Their explicit command targets remain independent of interactive public-profile context and namespace selection.

Select one recorded cluster; commands refuse existing context files instead of overwriting local work:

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

For Base's supported self-managed single-node machine scope, derive the administration context file without assuming Hetzner:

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

Skip machine scope for externally supplied/provider-managed cluster access. For each recorded application deployment, select its ID and derive the ordinary or nested replacement context file:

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

Enter the selected directory and wait for the next prompt. Follow the displayed recorded-version package instructions with its retained `KUBE_CONTEXT`, deployment and namespace. Keep generated context files rebuildable or retain their reviewed code.

## Work with an existing cluster

Use the Operator manual's [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation) for interactive Kubernetes and native SSH, or [service operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#work-with-a-service) for application work. This recipe owns provider maintenance, context-file reconstruction and access preparation below; do not repeat provisioning to resume an installation.

Once the workstation is prepared, use ordinary `cd` and the normal direnv prompt hook. The installation loader replaces inherited Kubernetes/password-store access and clears native Helm/Kubernetes target and authentication overrides, including kubectl preferences that can inject flags. It leaves the selected GPG identity, SSH agent and native operation preferences unchanged; Helm registry/cache configuration remains available for artifact acquisition. Leaving the installation restores the caller's environment.

### If your administrative address changed

For Hetzner, [update the administrator IPv4 allowance](docs/hetzner.md#if-your-public-ip-changed). For Proxmox, check whether the new address is still within the admitted networks; [guest admission maintenance](docs/proxmox.md#check-and-maintain-guest-admission) owns any approved policy change.

### Machine administration

Select the recorded cluster's `base/` directory for provider administration, then wait for the next prompt. Its administration context file calls `load_hetzner` or `load_proxmox`; Hetzner scope binds [only the selected provider's credentials](docs/hetzner.md#selected-provider-access), while Proxmox scope selects the retained node, SSH config/host and observed VMID. Return to cluster scope for the common K3s procedure. Explicit native SSH also works without the workstation adapter:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1"
```

Run `exit` in the VM shell to return to the workstation before changing scope.

## Enable public Kubernetes profiles

This optional access mode uses native Kubernetes exec authentication: `pass show` decrypts the stored `ExecCredential` and returns it directly to the Kubernetes client. No credential plugin, lifecycle hook, daemon or plaintext credential cache is required. Install `pass`, `jq`, `openssl` and `shasum` in addition to the workstation prerequisites. Keep the existing `GNUPGHOME`; authorize its identity for the installation's protected store beforehand. The loader never selects a keyring or changes GPG cache policy.

A writable temporary directory is required for the nonsecret working kubeconfig. If no safe working file can be created, native clients are disabled rather than falling back to another target.

The [one-time workstation setup](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#install-and-configure) initializes `BARTL_SHELL_SESSION` before the normal direnv hook in each interactive Bash. Keep that value; do not assign it in `.envrc`. For an already open Bash without it, initialize it once before entering the installation:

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

Each shell has its own disposable public kubeconfig. Retained inline access inputs and encrypted pass entries remain authoritative. Context and namespace survive subdirectory changes and unchanged reloads. Leaving and re-entering the same unchanged installation in the same shell can retain selection. Changing the installation or its projected public inputs resets selection.

Later activations remove recognized working files only for confirmed dead same-user shells; live or uncertain owners and unexpected files are left alone. Temporary-directory cleanup may also remove these nonsecret working copies.

On activation, the loader validates inline access and decrypts every referenced ExecCredential without printing or writing it. Authentication uses the installation's sibling `PASSWORD_STORE_DIR`. Invalid records, missing credentials, denied decryption or an invalid/dead shell identifier disable Kubernetes access with a visible error and clear command metadata, without restoring a personal target. Correct the input or unlock the inherited identity and run `direnv reload`; other shells are unaffected. SSH remains independent: a readable reviewed root `ssh.config` is selected through `BARTL_SSH_CONFIG` even when Kubernetes or pass validation fails. Without that file, there is no previous-installation SSH fallback.

### Native SSH and public trust

Retain endpoint connection metadata under `sshAccess.endpoints.<name>` in `installation.yaml`: `owner: {kind: provider|vm, id: ...}`, `aliases`, `host`, `user` and optional `port`. Keep guest aliases such as `c1n1` and `cluster-1-node1` on the same endpoint. Normal client authentication uses the prepared workstation's SSH agent and defaults; no public-key selector is generated. An optional endpoint `privateKeyFile` deliberately selects an independently retained absolute private-key path with `IdentitiesOnly yes`. No private key is created or copied.

Activation atomically derives one root `ssh.config`, independently of pass decryption, even before endpoints are recorded. The [one-time workstation adapter](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#native-installation-ssh) supplies `-F "$BARTL_SSH_CONFIG"` to native SSH, including SSH spawned by Git through `PATH`. Successful generation selects the absolute checkout-local path without choosing a cluster; failed generation clears selection. Known aliases bypass proxy commands; unknown reserved `c<digits>n<digits>` aliases fail closed. The file ends with `Match all` and `Include ~/.ssh/config` for common user defaults, without environment-dependent guards. Remove old per-installation Includes from user configuration to prevent recursion. System `ssh_config` is intentionally not loaded under `-F`; a later explicit `-F` wins naturally. Without selection the adapter runs native SSH unchanged.

The common defaults are `StrictHostKeyChecking accept-new` and absolute `UserKnownHostsFile "$WORK_DIR/known_hosts"` for all SSH destinations in the selected installation. First contact automatically retains the presented key (TOFU); match the intended endpoint/resource beforehand and investigate changed-key failures. Explicit command-line options still take precedence. OpenSSH owns this one trust file; activation never creates, truncates or reconstructs it. Keep it across reloads, do not export/synchronize it, and do not retain host keys in inventory. Ignore `/ssh.config` and `/known_hosts` in installation Git; preserve the root loader.

`certificateAuthorities.<name>` retains certificate-only PEM bundles and relative `files` destinations, reconstructed without secret retrieval. Ignore generated paths in installation Git; deleting them and reloading must reconstruct the same native inputs.

### Retain guest SSH connection inputs

Before first guest contact, match the provider resource, then retain its endpoint. From the selected cluster's `base/` directory, set `SSH_USER` to the provider's root/debian account. `HOST`, `CLUSTER_ID` and `VM_ID` are the selected provider inputs. The approved public key is still supplied to provisioning, not used as client identity metadata. For deliberately independent private-key access only, set `SSH_PRIVATE_KEY_FILE` to the approved existing absolute path before this block:

```bash
set -euo pipefail
export HOST SSH_USER
if [ -n "${SSH_PRIVATE_KEY_FILE:-}" ]; then
  [[ "$SSH_PRIVATE_KEY_FILE" == /* ]] && test -f "$SSH_PRIVATE_KEY_FILE"
  export SSH_PRIVATE_KEY_FILE
fi
yq -e '.sshAccess.endpoints[strenv(VM_ID)] == null' "$VALUES" >/dev/null
yq -i '
  .sshAccess.endpoints[strenv(VM_ID)] = {
    "owner":{"kind":"vm","id":strenv(VM_ID)},
    "aliases":[(strenv(CLUSTER_ID) + "-node1"), ("c" + (strenv(CLUSTER_ID) | sub("^cluster-"; "")) + "n1")],
    "host":strenv(HOST), "user":strenv(SSH_USER)
  }' "$VALUES"
if [ -n "${SSH_PRIVATE_KEY_FILE:-}" ]; then
  yq -i '.sshAccess.endpoints[strenv(VM_ID)].privateKeyFile = strenv(SSH_PRIVATE_KEY_FILE)' "$VALUES"
fi
direnv reload
```

Continue at the next prompt, then perform the provider procedure's first connection with `ssh -F "$WORK_DIR/ssh.config"`. After first contact, require `ssh -F "$WORK_DIR/ssh.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s` to equal the retained VM name. Provider administration can use a separate `owner: {kind: provider, id: ...}` endpoint in the same root config; its `credentials.file` is `ssh.config`.

## Follow Kubernetes events

After selecting the cluster in another terminal, run either follower. `Ctrl-c` stops the follower, not the service:

```bash
kubectl --context "$KUBE_CONTEXT" get events --all-namespaces --watch
```

```bash
ssh -F "$WORK_DIR/ssh.config" -t "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then journalctl -u k3s -f; else sudo -n journalctl -u k3s -f; fi'
```

## Prepare service DNS

Use the calling package's declared hostname and observed ingress/SSH address with its existing service-DNS authorization. This also works for standalone packages and supplied clusters. DNS routing is independent of DNS-01 issuance; never use the certificate-runtime key for these operations. DNS changes neither open firewalls nor isolate a retired source.

Set `DNS_HOST` to that hostname and `DNS_IPV4` to its actual destination. Select the authorized `DNS_ZONE`; when using installation inventory, read the existing `.dns.provider` binding and `.providers` entry rather than registering another provider. Preserve existing provider support: use its native interface, including the package's deSEC procedure where selected. For hosting.de, continue below.

### Inspect hosting.de service DNS

In the calling package's workstation Bash shell, supply the authorized `HOSTINGDE_OPERATOR_API_KEY` through its protected environment, separately from `HOSTINGDE_API_KEY`. Set `DNS_ZONE` explicitly for standalone operation; otherwise the block reads the retained zone. It reads only the selected zone and prepares native request/readback functions used by creation, replacement and removal below. No Base checkout, VM metadata or new inventory entry is required.

```bash
set +x
set -euo pipefail
: "${DNS_HOST:?Use the declared service hostname}"
: "${HOSTINGDE_OPERATOR_API_KEY:?Supply the authorized record-management key in the environment}"
export HOSTINGDE_OPERATOR_API_KEY
DNS_ZONE=${DNS_ZONE:-$(yq -er '.providers[.dns.provider].scope.zone // .dns.root' "$VALUES")}
case "$DNS_HOST" in "$DNS_ZONE"|*."$DNS_ZONE") ;; *) exit 1 ;; esac
DNS_API=https://secure.hosting.de/api/dns/v1/json
hostingde_request() {
  jq -ce '. + {authToken:env.HOSTINGDE_OPERATOR_API_KEY}' |
    curl --fail --silent --show-error --connect-timeout 10 --max-time 20 \
      --header 'Content-Type: application/json' --header 'Accept: application/json' \
      --data-binary @- "$DNS_API/$1" |
    jq -e 'if .status == "success" or .status == "pending" then .
      else error("hosting.de request failed; reconcile before retrying") end'
}
hostingde_zone() {
  jq -nc --arg zone "$DNS_ZONE" '{filter:{field:"zoneName",value:$zone},limit:2,page:1}' |
    hostingde_request zonesFind |
    jq -e --arg zone "$DNS_ZONE" '
      select(.status == "success" and .response.totalEntries == 1 and
        ((.response.totalPages // 1) == 1)) |
      .response.data | select(length == 1) | .[0] |
      select(.zoneConfig.name == $zone)'
}
hostingde_routes() {
  jq -c --arg host "$DNS_HOST" '[.records[] |
    select(.name == $host and (.type == "A" or .type == "AAAA" or .type == "CNAME")) |
    {id,name,type,ttl,content}]'
}
hostingde_wait() {
  local attempt after actual
  for attempt in $(seq 1 30); do
    after=$(hostingde_zone) || return 1
    actual=$(hostingde_routes <<<"$after") || return 1
    if jq -e '.zoneConfig.status == "active"' <<<"$after" >/dev/null &&
      jq -en --argjson actual "$actual" --argjson expected "$DNS_EXPECTED" \
        '($actual | length) == ($expected | length) and
          (if ($expected | all(has("id"))) then
            ($actual | sort_by(.id)) == ($expected | sort_by(.id))
          else
            ($expected | length) == 1 and
            ($actual[0].id | type == "string" and length > 0) and
            ($actual | map(del(.id))) == $expected
          end)' >/dev/null; then
      return 0
    fi
    sleep 5
  done
  return 1
}
DNS_BEFORE=$(hostingde_zone)
jq -e '.zoneConfig.status == "active"' <<<"$DNS_BEFORE" >/dev/null
DNS_RECORDS=$(hostingde_routes <<<"$DNS_BEFORE")
printf '%s\n' "$DNS_RECORDS" | jq .
```

Inspect the printed routing records and confirm authorization before continuing. On a conflict, failed observation or uncertain write, stop and reread the zone before deciding whether another write is needed; do not blindly retry. Respect provider rate limits and `Retry-After`. The [native API](https://www.hosting.de/api/#updating-records-in-a-zone) changes only the records in its add/modify/delete lists; do not replace the zone or whole RRset.

### Create or reuse an initial A record

Run [Inspect hosting.de service DNS](#inspect-hostingde-service-dns) first. This path permits no existing route, or exactly one A record already matching `DNS_IPV4`. Conflicting A, AAAA or CNAME records require a separately authorized correction, not automatic deletion. New records use `DNS_TTL` (default 3600); an existing matching record keeps its actual TTL. The ACME reference selects 300 for new records.

```bash
: "${DNS_IPV4:?Use the observed destination IPv4}"
jq -en --arg ip "$DNS_IPV4" '$ip | split(".") |
  length == 4 and all(.[]; test("^(0|[1-9][0-9]{0,2})$") and tonumber <= 255)' >/dev/null
DNS_EXPECTED=$DNS_RECORDS
if [ "$(jq length <<<"$DNS_RECORDS")" = 0 ]; then
  DNS_TTL=${DNS_TTL:-3600}
  jq -en --arg ttl "$DNS_TTL" '$ttl | test("^[1-9][0-9]*$")' >/dev/null
  DNS_EXPECTED=$(jq -nc --arg host "$DNS_HOST" --arg ip "$DNS_IPV4" --argjson ttl "$DNS_TTL" \
    '[{name:$host,type:"A",content:$ip,ttl:$ttl}]')
  jq -nc --arg zone "$DNS_ZONE" --argjson records "$DNS_EXPECTED" \
    '{zoneName:$zone,recordsToAdd:$records,recordsToModify:[],recordsToDelete:[]}' |
    hostingde_request recordsUpdate | jq '{status,warningCodes:[.warnings[]?.code]}'
else
  jq -e --arg ip "$DNS_IPV4" 'length == 1 and .[0].type == "A" and .[0].content == $ip' \
    <<<"$DNS_RECORDS" >/dev/null
fi
hostingde_wait
```

Review any warning codes; normalization that differs from the intended record fails readback and must be reconciled, not silently accepted. A pending response is not completion. Continue at [Verify service DNS publication](#verify-service-dns-publication), then return to the calling package's source-binding retention and TLS preparation.

## Change a service address

Confirm source isolation at the calling package's production-cutover boundary. Set `DNS_HOST`, target `DNS_IPV4` and `DNS_SOURCE_IPV4` from the independently retained source assignment; a current DNS answer alone does not establish ownership. If the source assignment is absent or ambiguous, stop and reconcile it. This sequence changes exactly one A record, with no AAAA or CNAME at the hostname, preserving ID and TTL. For another selected provider use its native interface with the same ownership boundaries.

For hosting.de, run [Inspect hosting.de service DNS](#inspect-hostingde-service-dns) in this shell, then:

```bash
: "${DNS_SOURCE_IPV4:?Use the retained source assignment}"
: "${DNS_IPV4:?Use the observed target ingress IPv4}"
for address in "$DNS_SOURCE_IPV4" "$DNS_IPV4"; do
  jq -en --arg ip "$address" '$ip | split(".") |
    length == 4 and all(.[]; test("^(0|[1-9][0-9]{0,2})$") and tonumber <= 255)' >/dev/null
done
DNS_RECORD=$(jq -ce --arg source "$DNS_SOURCE_IPV4" --arg target "$DNS_IPV4" '
  select(length == 1) | .[0] |
  select(.type == "A" and (.content == $source or .content == $target)) |
  select((.id | type == "string" and length > 0) and (.ttl | type == "number"))
' <<<"$DNS_RECORDS")
DNS_EXPECTED=$(jq -c --arg ip "$DNS_IPV4" '[.content = $ip]' <<<"$DNS_RECORD")
if [ "$(jq -r .content <<<"$DNS_RECORD")" != "$DNS_IPV4" ]; then
  jq -nc --arg zone "$DNS_ZONE" --argjson records "$DNS_EXPECTED" \
    '{zoneName:$zone,recordsToAdd:[],recordsToDelete:[],recordsToModify:$records}' |
    hostingde_request recordsUpdate | jq '{status,warningCodes:[.warnings[]?.code]}'
fi
hostingde_wait
```

Review warnings and require successful readback, then [verify publication](#verify-service-dns-publication). Only after convergence return to the calling package to update its retained address and continue acceptance. Already matching target routing makes no write.

## Verify service DNS publication

For creation or replacement, keep `DNS_HOST`, `DNS_ZONE` and `DNS_IPV4` from the calling shell. Query each authority and both public resolvers for all routing types:

```bash
DNS_SERVERS=$(dig +short "$DNS_ZONE" NS)
test -n "$DNS_SERVERS"
for server in $DNS_SERVERS; do
  for type in A AAAA CNAME; do
    dig @"$server" "$DNS_HOST" "$type" +norecurse +noall +comments +answer +authority
  done
done
for resolver in 1.1.1.1 8.8.8.8; do
  for type in A AAAA CNAME; do
    dig @"$resolver" "$DNS_HOST" "$type" +noall +comments +answer +authority
  done
done
```

Require `NOERROR`, authoritative `aa` from every authority, exactly the intended A address and no AAAA/CNAME answers; hosting.de must answer from all three `ns1.hosting.de`, `ns2.hosting.de`, `ns3.hosting.de`. Both recursive answers must match. Allow the previous TTL and negative-cache lifetime to expire and retry within that cache window; do not write again to fix a cached answer. If the window expires, report authoritative versus recursive state and stop the dependent acceptance. The actual administrator and service clients may cache independently; verify their route before useful-service acceptance. DNS publication proves neither TLS, service reachability nor a validated DNSSEC chain. Return to the calling package after convergence.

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

Confirm the exact assignment belongs to the retired service and is no longer needed by finalization or any surviving consumer. A matching hostname alone does not authorize deletion. If ownership or current use is unclear, stop. For a provider other than hosting.de, use its native console/API with the same exact-value boundaries.

For hosting.de, run [Inspect hosting.de service DNS](#inspect-hostingde-service-dns) in this shell, then remove only the matching retired record. A hostname now routing to a replacement keeps its replacement values and TTL; an already absent retired value makes no write.

```bash
DNS_DELETE=$(jq -ce --arg type "$DNS_TYPE" --arg value "$DNS_RETIRED_VALUE" \
  '[.[] | select(.type == $type and .content == $value)] |
    select(length <= 1) |
    if length == 1 then
      select(.[0].id | type == "string" and length > 0)
    else . end' <<<"$DNS_RECORDS")
DNS_EXPECTED=$(jq -c --arg type "$DNS_TYPE" --arg value "$DNS_RETIRED_VALUE" \
  '[.[] | select((.type == $type and .content == $value) | not)]' <<<"$DNS_RECORDS")
if [ "$(jq length <<<"$DNS_DELETE")" = 1 ]; then
  jq -nc --arg zone "$DNS_ZONE" --argjson records "$DNS_DELETE" \
    '{zoneName:$zone,recordsToAdd:[],recordsToModify:[],recordsToDelete:$records}' |
    hostingde_request recordsUpdate | jq '{status,warningCodes:[.warnings[]?.code]}'
fi
hostingde_wait
```

Review warning codes and require active-zone readback with retained routing records unchanged. Keep all other values in a multi-value RRset; do not delete the whole RRset unless every value is separately selected and authorized. Do not delete the zone, unrelated records, challenge TXT values or provider credentials here.

Repeat the DNS command block after the provider confirms the change. Require authoritative `aa` from every server (all three hosting.de authorities where selected) and public recursive answers without the retired assignment and with any replacement/borrowed values intact. `NOERROR` with no matching answer or `NXDOMAIN` after the last record's removal can establish absence; `SERVFAIL`, another DNS error or an empty failed lookup cannot. Cached recursive answers may persist for the previous TTL and negative-cache lifetime; allow that window to expire and repeat rather than changing resolvers to evade the check. If it expires without convergence, report the pending propagation and stop dependent disposal.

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

Run `node tests/service-dns.mjs` for the literal hosting.de creation, replacement and exact-record removal blocks with synthetic API responses. It checks retained IDs/TTLs, shared-value preservation, refusal boundaries and bounded pending readback without credentials or network access.

Run `node tests/inventory.mjs` for native DNS01 issuer/webhook and PVC rendering from typed inventory, including refusal of absent selections. `tests/profiles.mjs` also exercises inline access, independent SSH projection with denied decryption, rebuildable service trust and a public CA bundle larger than a command-line argument.

Run `node --test tests/ssh.mjs` for atomic SSH generation, extraction/write failures, safe paths, parallel generation, native `ssh -G`, direnv reload/leave behavior and moved checkouts. It uses only temporary local fixtures and needs Bash, direnv, yq, jq, OpenSSL and OpenSSH, not Kubernetes or pass credentials.

Run `node tests/naming.mjs` for both providers' customer-prefixed names, later cluster numbers, unchanged retained names, guest-hostname checks and the explicit K3s node-name argument. It executes the recipe transformations and stubbed hostname handoffs without infrastructure access.

Run `node tests/profiles.mjs` for public profile projection, synthetic pass/ExecCredential validation, real two-interactive-shell direnv isolation, native kubectx/kubens mutation and subdirectory/reload persistence, inherited target isolation, selected-provider credential scope/reload/failure, fail-closed kubectl refusal, and conservative live/orphan-slot collection. It additionally needs native kubectl, kubectx, kubens, Helm, hcloud, jq and OpenSSL. Kubernetes/Helm authentication is exercised against an isolated localhost TLS fixture with synthetic credentials; SSH effective configuration is inspected without connecting. These checks use no live infrastructure, personal configuration changes or real credentials.

## License

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
