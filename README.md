# K3s base

Base creates independent single-node K3s clusters, one Debian 13 amd64 VM per cluster, on Hetzner or Proxmox. It supplies Traefik, NetworkPolicy and cert-manager. Storage is node-local: there is no HA, replication or host/provider-loss guarantee. Application packages own backups and reconstruction.

Keep actual installation records, protected inputs and raw qualification output outside this product repository. For changes to the recipe or loader, see [repository instructions](AGENTS.md).

- New cluster: [prepare the workstation](#prerequisites), [get Base](#get-the-base-recipe), [select the installation](#select-the-installation-for-the-new-cluster) and [provision with one provider](#choose-the-provider).
- Existing cluster: [resume operation or recover access](#work-with-an-existing-cluster), without provisioning again.
- Service inputs: [service DNS](#prepare-service-dns), [TLS](docs/k3s.md#prepare-an-application-certificate) and [external PVCs](docs/k3s.md#render-an-external-pvc).
- Disposal: [remove only the selected cluster](#remove-the-selected-cluster) after its services are retired.

## Prerequisites

Use [prepared workstation Bash](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#one-time-workstation-preparation) with direnv enabled. Run the [common workstation checks](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-the-workstation) and the additional checks for your provider and access method. Provider administration needs its own tools and authority; retained Kubernetes access does not.

## Get the Base recipe

Use the retained recipe checkout for an existing installation. This block obtains a checkout for new provisioning or for [supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#use-supplied-cluster-access). For supplied access, stop after setting `BASE_REPO` and return to that procedure; do not provision a VM.

```bash
set -euo pipefail  # Stop creation on command, variable or pipeline errors.
umask 077          # Create access files readable only by this user.

git clone https://github.com/bartlapp/base-k3s.git
cd base-k3s

export BASE_REPO="$PWD"
```

## Select the installation for the new cluster

Run one starting path below. Wait for the next prompt after entering the installation so the root `.envrc` loads `WORK_DIR`, `VALUES` and retained access.

Independently supplied credentials and a protected native kubeconfig do not require installation Git repositories or `pass`. For the optional [two-repository path](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retain-local-repositories), check the following **before provisioning**:

- The installation and encrypted sibling store are separate Git repositories with approved access.
- `credentials.passStore` names the sibling directory, and `PASSWORD_STORE_DIR` points there after direnv activation.

The new-installation block creates a directory and an initial record, not these repositories. If you already have the pair and its installation record, use the existing installation path.

### Use an existing installation

Enter its actual installation root, which already contains `installation.yaml` and the approved root `.envrc`:

```bash
cd "$HOME/bartl/acme/acme-installation"
```

At the next prompt, skip the new-installation block and [choose the provider](#choose-the-provider).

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

Continue at the next prompt. The directory now contains the record and reviewed root loader, not a VM or Kubernetes access.

## Choose the provider

Choose one provider and follow its procedure through the VM and SSH checks. It hands over the retained guest SSH alias and IPv4 API endpoint to the common K3s procedure.

- [Hetzner](docs/hetzner.md): project access, public VM and dedicated firewall.
- [Proxmox](docs/proxmox.md): existing hypervisor, VM and routed IPv4 access.

Choose a stable unused `cluster-N` with a positive `N`. The provider name, guest hostname and initial Kubernetes node name are `<customer>-cNn1`; this recipe creates only node `n1`. Avoid name collisions across the customer's installations. Removing a cluster does not renumber the others. Resume with the recorded `vms.<id>.configuration.name`, not a new derivation.

## Install K3s

After the provider handoff, [install K3s](docs/k3s.md#install-k3s) from the selected cluster directory. That procedure bootstraps the node, prepares workstation access, installs cert-manager and verifies the result. Its [handover](docs/k3s.md#retain-access-and-continue) leads to service installation or concludes a base-only run. Installing cert-manager alone does not issue certificates.

## Reconstruct direnv context files

Use this only to rebuild missing local context files, not to recover workloads or provision resources. Start at the installation root with the approved root `.envrc` and `installation.yaml` in place; wait for direnv to load them. Retain the root `.envrc` as delivery code. Activation rebuilds `ssh.config`, public TLS trust and the per-shell Kubernetes config; it does not reconstruct `known_hosts`.

The small `.envrc` files below call the root loader and select recorded IDs. They add no configuration. Deployment files select recorded package targets independently of the terminal's interactive context and namespace.

Start with one recorded cluster. Run only the blocks for missing files; they refuse to overwrite existing files.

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

For a Base-managed single-node cluster, derive the provider `base/` context from the recorded VM. Skip this block for supplied or provider-managed Kubernetes access.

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

For each application with a missing deployment context file, select its recorded deployment. The same block handles the ordinary and nested replacement paths.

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

Enter the rebuilt directory and wait for the next prompt. For applications, use the displayed exact-version instructions; for machine administration, continue below. Retain reviewed context files or rebuild them from the record when needed.

## Work with an existing cluster

For routine work, use the Operator manual's [daily Kubernetes and SSH procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#daily-operation) or [recorded service procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#work-with-a-service). See [events and service logs](#follow-kubernetes-events) for diagnosis. Do not repeat provisioning.

For a fresh workstation, retrieve the [retained installation and protected inputs](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retrieve-installation-repositories), or obtain the independently supplied record and native access. [Rebuild missing context files](#reconstruct-direnv-context-files), not the cluster. If the infrastructure is lost, prepare an independent target and follow the [service recovery and activation procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-recovery-and-activation) and each package's recovery instructions. Base does not restore application data or authorize cutover.

### If your administrative address changed

For Hetzner, [update the administrator IPv4 allowance](docs/hetzner.md#if-your-public-ip-changed). For Proxmox, [check guest admission](docs/proxmox.md#check-and-maintain-guest-admission) and change only an approved policy.

### Machine administration

From the recorded cluster directory, enter `cd "$CLUSTER_WORK_DIR"` and wait for the next prompt. Use [Hetzner access](docs/hetzner.md#selected-provider-access) or [Proxmox machine inspection](docs/proxmox.md#resume-and-inspect-the-machine). Return to cluster scope for Kubernetes. Native guest SSH works without the workstation adapter:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1"
```

Run `exit` in the VM shell to return to the workstation before changing scope.

## Enable public Kubernetes profiles

This optional mode uses native Kubernetes exec authentication: `pass show` sends the decrypted `ExecCredential` directly to the client without a plaintext cache. It needs `pass`, `jq`, `openssl`, `shasum`, an authorized keyring for the installation's store and writable temporary storage for the nonsecret working kubeconfig.

The [one-time workstation setup](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#install-and-configure) initializes `BARTL_SHELL_SESSION` before the direnv hook. Do not set it in `.envrc` or replace it when switching installations. For an already open Bash without it, initialize it once before entering the installation:

```bash
export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"
```

For each participating cluster, the record pairs inline `kubeconfig.access` with `kubeconfig.credential.passEntry`. It retains the full context, `observed.api.endpoint`, the public CA as base64 PEM and any selected namespace. `access.interactiveMode` defaults to `Never`; `IfAvailable` is supported, `Always` is not. The sibling store named in `credentials.passStore` holds the referenced `client.authentication.k8s.io/v1` `ExecCredential`.

To prepare these inputs from a protected native kubeconfig, continue below. Without inline profiles, a context-only record can use a native file at `clusters/<id>/base/kubeconfig`; it must have a selected context and server. The loader does not modify that file.

### Retain first or existing native access

Start in the prepared cluster directory after [first workstation access](docs/k3s.md#enable-workstation-access) or [supplied native access preparation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#prepare-supplied-native-access). The protected working copy must be at `$CLUSTER_WORK_DIR/kubeconfig`, with a token or certificate/key; native flattening embeds referenced CA/certificate/key files. Unsupported plugin-only authentication, impersonation, proxy and TLS overrides stop before any credential or record write. Request supported access rather than adding an adapter.

Before running the block, confirm the approved sibling store and its existing recipients under [Select the operating identity](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#select-the-operating-identity). Keep the existing shell identifier. This converts access; it does not initialize the store, change recipients or rotate credentials.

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

At the next prompt, follow [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#daily-operation) from the installation root. Require the intended cluster's nodes through the newly selected context. Only then remove the now-unneeded plaintext copy with `rm -- "$SOURCE_KUBECONFIG"`. Never retain the generated terminal kubeconfig as an input. On resumption reuse the record and encrypted `ExecCredential`. If you came from Base bootstrap, [return to the saved cluster directory](docs/k3s.md#return-from-two-store-access-preparation).

### Selection, reload and failures

The loader replaces inherited Kubernetes and password-store access, clears native Helm/Kubernetes target and authentication overrides (including kubectl preferences that inject flags), and preserves the GPG identity, SSH agent, ordinary native operation preferences and Helm registry/cache configuration. Leaving restores the caller's environment.

When any inline profile is present, the root projects all inline profiles into one nonsecret per-shell `KUBECONFIG`. Full retained contexts name the entries; no personal config is merged. Without an interactive selection, the reserved `__base_access_disabled__` current context makes untargeted kubectl fail locally until `kubectx` selects one. Cluster and deployment directories do not change that interactive selection; package commands use their explicit context and namespace. A cluster with only a native kubeconfig in such an installation must use that file explicitly; it is not in the public projection.

Without inline profiles, cluster scope selects its retained native file when usable. Missing or incomplete access disables native clients rather than using `/dev/null` and risking a client-go default-target fallback. A missing safe writable working file also disables access.

Context and namespace survive unchanged reloads and subdirectory changes and can survive leaving and re-entering the same unchanged installation in the same shell. Changing installations or projected inputs resets them. Later activation removes only recognized working files of confirmed dead same-user shells. Temporary-directory cleanup may also remove these disposable files.

Activation validates the record and decrypts referenced ExecCredentials without printing or writing them. Invalid input, denied decryption, missing credentials or an invalid/dead shell identifier visibly disable Kubernetes and clear command metadata without restoring a personal target. Correct the input or unlock the inherited keyring and run `direnv reload`; other shells are unaffected. SSH projection is independent of pass/Kubernetes validation and never falls back to another installation's config.

### Native SSH and public trust

Retain endpoint connection metadata under `sshAccess.endpoints.<name>` in `installation.yaml`: `owner: {kind: provider|vm, id: ...}`, `aliases`, `host`, `user` and optional `port`. Keep guest aliases such as `c1n1` and `cluster-1-node1` on the same endpoint. Normal client authentication uses the prepared workstation's SSH agent and defaults; no public-key selector is generated. An optional endpoint `privateKeyFile` deliberately selects an independently retained absolute private-key path with `IdentitiesOnly yes`. No private key is created or copied.

Activation writes `ssh.config` atomically at the installation root and selects it through `BARTL_SSH_CONFIG`, even before endpoints are registered. For native SSH, Git and explicit `-F` usage, see the [SSH adapter, defaults and verification](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#native-installation-ssh).

OpenSSH uses trust on first use (TOFU). Match the endpoint to the provider resource before connecting. OpenSSH keeps the first key in `$WORK_DIR/known_hosts` across reloads. Investigate changed keys instead of resetting trust. Do not export or synchronize host keys or copy them into inventory. Ignore generated `/ssh.config` and `/known_hosts` in installation Git, but retain the root loader.

`certificateAuthorities.<name>` retains certificate-only PEM bundles and relative `files` destinations, reconstructed without secret retrieval. Ignore generated paths in installation Git; deleting them and reloading must reconstruct the same native inputs.

### Retain guest SSH connection inputs

From the selected cluster's `base/` directory, use the verified provider's `HOST`, `CLUSTER_ID` and `VM_ID`. Set `SSH_USER` to the guest administrator (`root` or `debian`). For deliberately independent private-key access only, set `SSH_PRIVATE_KEY_FILE` to the approved existing absolute path. The approved public key belongs in provisioning, not in client metadata.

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

Continue at the next prompt with the provider's first-contact and hostname checks. On first contact verify the intended endpoint; the provider checks require strict host-key checking after that contact. Proxmox administration may also use a separate provider-owned endpoint in this root config.

## Follow Kubernetes events

Follow Kubernetes events from a second terminal with the intended Kubernetes access and `KUBE_CONTEXT` selected. Follow the guest's K3s journal only for a Base VM with retained SSH access. `Ctrl-c` stops either follower, not the service.

```bash
kubectl --context "$KUBE_CONTEXT" get events --all-namespaces --watch
```

```bash
ssh -F "$WORK_DIR/ssh.config" -t "$CLUSTER_ID-node1" 'if [ "$(id -u)" -eq 0 ]; then journalctl -u k3s -f; else sudo -n journalctl -u k3s -f; fi'
```

## Prepare service DNS

Start in the calling package's workstation Bash. Use its declared hostname (`DNS_HOST`), observed ingress or SSH IPv4 (`DNS_IPV4`) and authorized zone (`DNS_ZONE`). In inventory, consult the existing `.dns.provider` and its `.providers` entry; do not register another provider. This works for standalone packages and supplied clusters. Service DNS neither opens firewalls nor isolates a source, and it never uses the certificate-runtime key.

Use the selected provider's procedure, including the package's deSEC procedure when applicable. For hosting.de, [inspect DNS](#inspect-hostingde-service-dns) then [create or reuse the initial A record](#create-or-reuse-an-initial-a-record). Use the separate flows to [change an address](#change-a-service-address) or [remove an exact retired value](#remove-unused-service-dns-assignments).

### Inspect hosting.de service DNS

Provide the authorized service-DNS credential in `HOSTINGDE_OPERATOR_API_KEY`, not the certificate-runtime key. Set `DNS_ZONE` explicitly for standalone operation; otherwise the block derives the zone from the record. It reads the selected zone and prepares the request and readback functions for the next step. It needs no Base checkout, VM metadata or new inventory entry.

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

Inspect the printed routing records and confirm authorization. On conflict, failed observation or an uncertain write, stop and reread the zone before retrying. Respect rate limits and `Retry-After`. The [native API](https://www.hosting.de/api/#updating-records-in-a-zone) changes only the supplied add/modify/delete entries; never replace the whole zone or RRset.

### Create or reuse an initial A record

After [inspection](#inspect-hostingde-service-dns), require no route or exactly one A record already matching `DNS_IPV4`. Any conflicting A, AAAA or CNAME needs separate authorization. A new record uses `DNS_TTL` (default 3600; the ACME reference uses 300). An existing match keeps its TTL.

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

Review warnings and require matching active-zone readback; a pending response is not completion. [Verify publication](#verify-service-dns-publication) before returning to the package's source-binding retention and TLS preparation.

## Change a service address

Confirm source isolation at the calling package's production-cutover boundary. Set `DNS_HOST` and the observed target `DNS_IPV4`; set `DNS_SOURCE_IPV4` from the independently retained source assignment, not from a live DNS answer. Stop if that assignment is unknown or ambiguous. Change exactly one A record, preserving ID and TTL, with no AAAA or CNAME at the hostname. Use the same ownership boundary with another provider's native interface.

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

Review warnings, require successful readback and [verify publication](#verify-service-dns-publication). Only then update the retained address in the calling package and continue acceptance. An already matching target makes no write.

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

Require `NOERROR` and exactly the intended A with no AAAA/CNAME answers from every authority and both recursive resolvers. Each authority must set `aa`; for hosting.de check all three (`ns1.hosting.de`, `ns2.hosting.de`, `ns3.hosting.de`). Wait out previous TTLs and negative-cache lifetimes rather than writing again. If answers still differ after that window, report authoritative versus recursive state and stop dependent acceptance. The actual administrator and service clients can cache separately; check their route before useful-service acceptance. DNS publication proves neither TLS, service reachability nor a validated DNSSEC chain.

## Remove unused service DNS assignments

Use the calling package's removal procedure and existing service-DNS authorization. Reuse the retained `.dns.provider` binding where applicable. Standalone packages and supplied clusters need no new provider binding or cleanup record.

Set `DNS_HOST` and `DNS_ZONE` to the retained hostname and authorized zone. Select `DNS_TYPE` and `DNS_RETIRED_VALUE` from the exact retired assignment. Repeat only for other selected assignments, such as a separate SSH hostname. Before changing anything, inspect the answers:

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

Confirm the exact value belongs to the retired service and that neither finalization nor a surviving consumer needs it. Stop if ownership or use is unclear. For another provider, use its native interface with the same exact-value boundary.

For hosting.de, [inspect the zone](#inspect-hostingde-service-dns) in this shell then remove only the retired value. Preserve IDs, values and TTLs now serving a replacement. An already absent value makes no write.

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

Review warnings and require active-zone readback with retained routes unchanged. Do not remove unrelated values, the zone, challenge TXT records or provider credentials. Delete a whole RRset only if every value was separately selected and authorized.

Repeat the DNS observation block. Require `aa` from each authority (all three for hosting.de) and public recursive answers without the retired assignment and with surviving values intact. `NOERROR` without the value or `NXDOMAIN` after the last record can establish absence; a failed lookup cannot. Wait out the previous TTL and negative-cache lifetime without changing resolvers. If answers do not converge, report propagation and stop dependent disposal.

Return to the package's remaining cleanup. For the next infrastructure step, use [certificate retirement](docs/k3s.md#remove-application-certificate) or [cluster disposal](#remove-the-selected-cluster) as applicable.

## Remove the selected cluster

Removal destroys the selected VM's node-local application data. Before entering provider scope:

1. Complete application finalization through the owning package ([Keycloak](https://github.com/bartlapp/bartl-keycloak/blob/main/README.md#removal), [Forgejo](https://github.com/bartlapp/bartl-forgejo/blob/main/README.md#remove-the-release), [Paperless](https://github.com/bartlapp/bartl-paperless/blob/main/README.md#remove-the-release), [Restic](https://github.com/bartlapp/bartl-restic/blob/main/README.md#supported-uninstall)), or establish permanent source retirement. Keep any controllers, DNS and backup access needed for finalization. Do not restart a retired source just to uninstall it. Settle backup and data retention.
2. Complete [service-DNS cleanup](#remove-unused-service-dns-assignments) for retired values only, preserving live replacement routes.
3. Complete [certificate cleanup](docs/k3s.md#remove-application-certificate) before removing the VM or its addresses. Require finalization of the relevant Challenges (or permanent source retirement) and verify that their TXT values are absent from authoritative and public recursive answers. Keep cert-manager, the webhook, issuer/account and runtime credentials available until cleanup succeeds on a live cluster. Shared encrypted DNS credentials and backup history are outside this disposal.

In the prepared cluster directory, confirm managed ownership and find the provider type from the recorded node and VM. For access-only `management: external`, stop: the external administrator owns removal.

```bash
yq -e '.clusters[strenv(CLUSTER_ID)] |
  .management == "self-managed" and .ownership == "managed"' "$VALUES" >/dev/null || exit 1
yq '.clusters[strenv(CLUSTER_ID)].nodes | keys' "$VALUES"
yq '.vms | map_values(.provider)' "$VALUES"
yq '.providers | map_values(.type)' "$VALUES"
```

Use only the procedure matching the recorded type. It verifies live identity and remaining consumers and keeps the records until resource absence is established.

- `hetzner`: [Remove the selected cluster at Hetzner](docs/hetzner.md#remove-the-selected-cluster).
- `proxmox`: [Proxmox removal](docs/proxmox.md#remove-the-selected-cluster).
- Missing or any other type: stop and resolve the provider procedure; there is no Hetzner fallback.

## Context regression

Run the relevant checks from this checkout. They use local fixtures rather than live infrastructure or credentials.

- `node tests/context.mjs`: real direnv activation for machine, external Kubernetes and application scopes, stale-field clearing and refusal boundaries. It needs Node.js 22, Bash, direnv and Mike Farah yq.
- `node tests/docs.mjs`: Bash syntax, local links and provider-free K3s procedure.
- `node tests/proxmox.mjs`: image and inventory transforms, native VM arguments, checksum failure, guest-rule rendering and scoped record removal.
- `node tests/service-dns.mjs`: literal creation, replacement and exact-record removal blocks with synthetic API responses. Checks IDs/TTLs, surviving values, refusal and bounded pending readback.
- `node tests/inventory.mjs`: typed DNS-01 and PVC rendering and refusal of missing selections.
- `node --test tests/ssh.mjs`: atomic SSH generation, extraction/write failures, safe paths, parallel generation, native `ssh -G`, direnv reload/leave and moved checkouts. It needs Bash, direnv, yq, jq, OpenSSL and OpenSSH, not Kubernetes or pass credentials.
- `node tests/naming.mjs`: recorded names across cluster numbers and resumption, guest-hostname checks and the explicit K3s node-name argument.
- `node tests/profiles.mjs`: public access and trust projection, synthetic `pass` data and a public CA bundle larger than an argument, independent SSH with failed decryption, shell isolation and native context/namespace selection, target clearing, selected-provider credential scope and reload, fail-closed access and orphan cleanup. It also needs kubectl, kubectx, kubens, Helm, hcloud, jq and OpenSSL. Kubernetes/Helm use a localhost TLS fixture; SSH inspection makes no connection.

## License

Original code and configuration are licensed under Apache-2.0; original documentation under CC-BY-4.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Upstream components retain their own licenses.
