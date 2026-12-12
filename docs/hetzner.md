# Hetzner single-node VM

Start at the [Base README](../README.md#get-the-base-recipe), select or create the installation, then follow this provider procedure. Use workstation Bash with direnv enabled and the [Hetzner tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#hetzner-operations). Creation needs an unused managed Debian 13 amd64 VM record and permission to create the VM, primary IPs and dedicated firewall in the selected project.

## Register the Hetzner project

Inspect the recorded providers:

```bash
yq '.providers // {}' "$VALUES"
```

If the intended project is already recorded, keep its entry name for the cluster configuration below and skip the registration block.

Otherwise, choose an unused entry name, the Hetzner project and one already supplied token source. Keep an explicitly selected `HETZNER_CREDENTIAL`; otherwise the example defaults to an encrypted entry in the installation's selected pass store. Select `{"file":"/absolute/path/to/provider-token"}` for an independently retained token file, or `{"environment":"ACME_HETZNER_TOKEN"}` for an explicitly supplied, distinct environment variable:

```bash
export PROVIDER_ENTRY=hetzner
export HETZNER_PROJECT=acme
export HETZNER_CREDENTIAL=${HETZNER_CREDENTIAL:-'{"passEntry":"providers/hetzner/token"}'}

yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "hetzner",
  "scope": {"project": strenv(HETZNER_PROJECT)},
  "credentials": env(HETZNER_CREDENTIAL)
}' "$VALUES"
```

`HETZNER_PROJECT` records the intended project; it does not select it. The referenced token determines the actual project. Keep an existing provider's credential binding rather than replacing it when adding a cluster.

## Selected provider access

The `base/` selector reads only the selected VM's provider credential reference and exports its token for native `hcloud`. A `passEntry` requires `pass` and the installation's configured `credentials.passStore`; a `file` contains the token itself and may be absolute or installation-relative. An `environment` source must name a separately supplied variable, such as `ACME_HETZNER_TOKEN`, not loader-owned `HCLOUD_TOKEN`. All three sources are read again on inventory reload. No provider token is selected at installation, cluster or application scope.

The loader uses `HCLOUD_CONFIG=/dev/null` and clears inherited provider context, endpoint and default SSH-key choices. It preserves native operation preferences and does not change `GNUPGHOME`, `SSH_AUTH_SOCK` or the agent's authorized keys. Missing, invalid or undecryptable selected credentials disable provider access without restoring another project's token; Kubernetes and SSH remain independent. Fix the selected credential source and reload direnv before continuing. Never infer the project from a personal CLI context.

## Define the new cluster

Choose an unused `cluster-N` key and installation-local VM identifier, an existing provider entry, and the server location and size. Follow the [new-VM naming convention](../README.md#choose-the-provider). For a second cluster, use `cluster-2` and `vm-2`.

```bash
export NEW_CLUSTER_ID=cluster-1
export NEW_VM_ID=vm-1
export CLUSTER_PROVIDER=hetzner
export CLUSTER_LOCATION=hel1
export CLUSTER_SERVER_TYPE=cpx32
```

Record the new VM and cluster:

```bash
[[ "$NEW_CLUSTER_ID" =~ ^cluster-([1-9][0-9]*)$ ]]
yq -i '
  .vms[strenv(NEW_VM_ID)] = {
    "provider": strenv(CLUSTER_PROVIDER),
    "ownership": "managed",
    "configuration": {
      "name": (strenv(CUSTOMER_ID) + "-c" + (strenv(NEW_CLUSTER_ID) | sub("^cluster-"; "")) + "n1"),
      "image": "debian-13",
      "serverType": strenv(CLUSTER_SERVER_TYPE),
      "location": strenv(CLUSTER_LOCATION)
    }
  } |
  .clusters[strenv(NEW_CLUSTER_ID)] = {
    "management": "self-managed",
    "ownership": "managed",
    "configuration": {"distribution": "k3s"},
    "nodes": {(strenv(NEW_VM_ID)): {"role": "server"}},
    "kubeconfig": {
      "context": (strenv(CUSTOMER_ID) + "-" + strenv(INSTALLATION_ID) + "-" + strenv(NEW_CLUSTER_ID))
    }
  }
' "$VALUES"
```

Add the cluster selector:

```bash
mkdir -p "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
cat > "$WORK_DIR/clusters/$NEW_CLUSTER_ID/.envrc" <<'EOF'
source_env ../../.envrc
load_cluster "${PWD##*/}"
EOF
cat > "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base/.envrc" <<'EOF'
source_env ../.envrc
load_hetzner
EOF
direnv allow "$WORK_DIR/clusters/$NEW_CLUSTER_ID"
direnv allow "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
cd "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
```

Continue at the next prompt. The `base/` selector loads the VM's provider context. Use creation only for an unprovisioned VM; resume existing resources by their recorded IDs.

## Create the VM with Hetzner

At the next prompt after entering `base/`, [selected provider access](#selected-provider-access) is already bound. Verify the record and project authorization without displaying its token:

```bash
yq '.providers[strenv(PROVIDER)] | {"scope": .scope, "credentials": .credentials}' "$VALUES"
test -n "${HCLOUD_TOKEN:-}"
```

Use the approved administrator public key, not an arbitrary available identity. Supply its absolute file path as `SSH_PUBLIC_KEY_FILE`; onboarding may already have selected it. The file must contain only the executing operator's one approved public key. An approved single-key file can be used directly, without copying it. List the registered provider keys and select the name whose fingerprint matches:

```bash
: "${SSH_PUBLIC_KEY_FILE:?Supply the approved administrator public-key file}"
ssh-keygen -E md5 -lf "$SSH_PUBLIC_KEY_FILE"
hcloud ssh-key list
read -r -p 'Registered SSH key name matching the approved fingerprint: ' SSH_KEY_NAME
export SSH_KEY_NAME
hcloud ssh-key describe "$SSH_KEY_NAME"
```

Confirm that the provider and file fingerprints match. Reuse that provider key; missing access does not authorize creating a replacement key or selecting another identity.

For an existing authorized SSH agent, use the public file as the native identity selector:

```bash
export SSH_IDENTITY_FILE="$SSH_PUBLIC_KEY_FILE"
ssh-add -L | ssh-keygen -E md5 -lf -
```

Require the selected fingerprint in the agent. This authenticates as that key's owner, not as a separate identity for the process running SSH. No private key is exported. If using an independently retained private-key file instead, set `SSH_IDENTITY_FILE` to its absolute path and verify its fingerprint with `ssh-keygen -E md5 -lf "$SSH_IDENTITY_FILE"`.

The creation block below installs the selected operator key. If additional administrators were approved, also match their public keys to registered provider keys and repeat `--ssh-key` for each of those names in `hcloud server create`. Keep `SSH_PUBLIC_KEY_FILE` and `SSH_IDENTITY_FILE` specific to the executing operator.

Inspect the selected size/location and confirm that the derived server name `$VM_NAME` is unused:

```bash
hcloud server-type describe "$SERVER_TYPE"
hcloud location describe "$LOCATION"
hcloud server list
```

This Hetzner profile admits SSH/API from your current public IPv4 only and HTTP/HTTPS from public IPv4/IPv6 clients. Confirm these are the authorized administrator and application networks. Create a dedicated firewall and record its ID immediately:

```bash
ADMIN_IPV4=$(curl --ipv4 --fail --silent --show-error https://api.ipify.org)
FIREWALL=$(hcloud firewall create --name "$VM_NAME" --output json |
  jq -ce '(.firewall // .) | {id, name} | select(.id != null)')
export FIREWALL
yq -i '.clusters[strenv(CLUSTER_ID)].observed.firewalls.admin =
  ((strenv(FIREWALL) | from_json) + {
    "type": "hetzner", "provider": strenv(PROVIDER), "ownership": "managed"
  })' "$VALUES"
FIREWALL_ID=$(jq -er '.id' <<< "$FIREWALL")
for port in 22 6443; do
  hcloud firewall add-rule "$FIREWALL_ID" --direction in --protocol tcp --port "$port" --source-ips "$ADMIN_IPV4/32"
done
for port in 80 443; do
  hcloud firewall add-rule "$FIREWALL_ID" --direction in --protocol tcp --port "$port" --source-ips 0.0.0.0/0,::/0
done
```

Create the VM. Hetzner installs the selected administrator key for root login; the VM generates its own SSH host keys on first boot:

```bash
mkdir -p "$CLUSTER_WORK_DIR"
OBSERVED=$(hcloud server create --name "$VM_NAME" --type "$SERVER_TYPE" --location "$LOCATION" \
  --image debian-13 --ssh-key "$SSH_KEY_NAME" --firewall "$FIREWALL_ID" --output json |
  jq -ce '.server | {
    server: {id, name},
    primaryIPv4: {id: .public_net.ipv4.id, address: .public_net.ipv4.ip, ownership: "managed"},
    primaryIPv6: {id: .public_net.ipv6.id, network: .public_net.ipv6.ip, ownership: "managed"}
  } | select(.server.id != null and .primaryIPv4.id != null and .primaryIPv6.id != null)')
export OBSERVED
yq -i '.vms[strenv(VM_ID)].observed = (strenv(OBSERVED) | from_json) |
  .clusters[strenv(CLUSTER_ID)].observed.api.endpoint =
    ("https://" + .vms[strenv(VM_ID)].observed.primaryIPv4.address + ":6443") |
  .clusters[strenv(CLUSTER_ID)].observed.firewalls.admin.attachedVms = [strenv(VM_ID)]' "$VALUES"
yq '.vms[strenv(VM_ID)].observed' "$VALUES"
```

Continue at the next prompt to load the observed IDs. If creation succeeded but recording failed, reconcile the returned resources through the provider API before continuing; do not create another VM.

## Prepare SSH access

On the workstation, configure SSH with your administrator identity and normal OpenSSH known-hosts defaults:

```bash
HOST=$(yq -er '.vms[strenv(VM_ID)].observed.primaryIPv4.address' "$VALUES")
hcloud server describe "$ID"
cat > "$CLUSTER_WORK_DIR/ssh.config" <<EOF
Host $CLUSTER_ID-node1
    HostName $HOST
    User root
    IdentityFile "$SSH_IDENTITY_FILE"
    IdentitiesOnly yes
    StrictHostKeyChecking ask
EOF
```

Compare the displayed ID, name and address with the record. Then connect interactively and accept the first presented host key using the [Operator manual's global TOFU procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#native-installation-ssh). Acceptance writes only to the operator's normal `~/.ssh/known_hosts`; do not export keys or retain extra trust files. Later connections reject unexplained changed keys, including after an address is reused:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

SSH may not be ready immediately after creation. If the connection is refused or times out, inspect `hcloud server describe "$ID"` and `hcloud firewall describe "$FIREWALL_ID"`, allow the guest to finish booting and reconnect. Investigate authentication or host-key errors rather than resetting trust.

## Verify the provider

In the provider `base/` directory, after its [selected provider access](#selected-provider-access) has loaded:

```bash
hcloud server describe "$ID"
hcloud firewall describe "$FIREWALL_ID"
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" 'bash -se' <<'REMOTE'
cat /etc/os-release
dpkg --print-architecture
lscpu
free -h
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS
df -h /
ip -4 address
ip -6 address
ip route
getent ahostsv4 deb.debian.org
curl --fail --silent --show-error --head https://get.k3s.io
REMOTE
test "$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s)" = "$VM_NAME"
```

Require the recorded Debian 13 amd64 server, its expected address and selected compute/disk capacity. The dedicated firewall must be attached to this VM, with TCP 22/6443 restricted to the authorized administrator IPv4/32 and TCP 80/443 public in this profile. No other attached rule may expose the API. Confirm outbound DNS and HTTPS access for Debian packages, the pinned K3s installer, image registries and charts. Application-specific dependencies may need additional egress. Node-local disk capacity must cover the selected applications, image downloads and reconstruction staging; this VM provides no replicated storage or host-loss persistence.

Retain the public authentication identity and connection metadata through [Retain guest SSH connection inputs](../README.md#retain-guest-ssh-connection-inputs), using `export SSH_USER=root`. Complete its reload and batch hostname check before K3s. Supply the approved public key at `SSH_PUBLIC_KEY_FILE`; do not create a replacement identity.

## Continue with K3s

After the provider and retained-access checks succeed, enter cluster scope:

```bash
cd "$WORK_DIR/clusters/$CLUSTER_ID"
```

Continue at the next prompt with [Install K3s](k3s.md#install-k3s). Cluster scope uses retained SSH/Kubernetes access without provider credentials.

## If your public IP changed

From the retained installation, select the recorded cluster to administer:

```bash
yq -r '.clusters | keys | .[]' "$VALUES"
read -r -p 'Cluster key: ' CLUSTER_ID
cd "$WORK_DIR/clusters/$CLUSTER_ID"
```

Wait for the next prompt, enter machine scope and continue at the following prompt so the selected provider access loads:

```bash
cd "$CLUSTER_WORK_DIR"
```

Inspect the recorded VM and dedicated firewall. Confirm the firewall is attached only to this VM and that its TCP 22/6443 rules are the administrative access rules:

```bash
hcloud server describe "$ID"
hcloud firewall describe "$FIREWALL_ID"
```

Update those two rules to your current public IPv4, preserving the other rules:

```bash
ADMIN_IPV4=$(curl --ipv4 --fail --silent --show-error https://api.ipify.org)
hcloud firewall describe "$FIREWALL_ID" --output json |
  jq --arg source "$ADMIN_IPV4/32" '.rules | map(
    if .direction == "in" and .protocol == "tcp" and (.port == "22" or .port == "6443")
    then .source_ips = [$source] else . end
  )' |
  hcloud firewall replace-rules "$FIREWALL_ID" --rules-file -
hcloud firewall describe "$FIREWALL_ID"
```

Require TCP 22/6443 to allow only your new IPv4/32. Return to cluster scope with `cd ..`, then continue at the next prompt with the Operator manual's [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#daily-operation).

## Remove the selected cluster

This removes one fully provisioned single-node cluster created by this recipe: its VM, dedicated firewall and primary IPs, destroying node-local application data. First complete the README's [cluster-removal prerequisites](../README.md#remove-the-selected-cluster), including application finalization or source retirement, retention decisions, exact service-DNS cleanup and certificate cleanup.

From the prepared cluster directory, select its machine context:

```bash
cd "$CLUSTER_WORK_DIR"
```

At the next prompt, with [selected provider access](#selected-provider-access) loaded, inspect the resources:

```bash
set -euo pipefail
yq '{"cluster": .clusters[strenv(CLUSTER_ID)], "vm": .vms[strenv(VM_ID)],
  "deployments": (.deployments // {} | with_entries(select(.value.cluster == strenv(CLUSTER_ID)))),
  "provider": .providers[strenv(PROVIDER)]}' "$VALUES"
hcloud server describe "$ID"
hcloud primary-ip describe "$IPV4_ID"
hcloud primary-ip describe "$IPV6_ID"
hcloud firewall describe "$FIREWALL_ID"
```

Confirm that these resources belong to the selected installation and have no other consumers. The VM, both IPs and firewall must be managed, not external/shared resources. Confirm retirement and data disposition for every displayed deployment; their records will be removed too.

Exclude concurrent inventory/provider changes until cleanup is complete. Before any provider deletion, check the single-node scope and protected-input consumers. A credential owned by a retiring VM, cluster or deployment must have no surviving consumers. Stop and settle that dependency explicitly; do not delete the binding or silently transfer ownership.

```bash
set -euo pipefail
# Guard the selected removal scope before provider deletion.
yq -o=json '.' "$VALUES" | jq -e --arg cluster "$CLUSTER_ID" --arg vm "$VM_ID" '
  [(.deployments // {} | to_entries[] | select(.value.cluster == $cluster) | .key)] as $retired |
  ([{kind: "cluster", id: $cluster}, {kind: "vm", id: $vm}] +
    ($retired | map({kind: "deployment", id: .}))) as $scope |
  .clusters[$cluster].ownership == "managed" and
  .vms[$vm].ownership == "managed" and
  (.clusters[$cluster].nodes | keys) == [$vm] and
  all((.clusters // {} | to_entries[] | select(.key != $cluster) | .value);
    ((.nodes // {} | has($vm)) | not) and
    all((.observed.firewalls // {} | .[]); all((.attachedVms // [])[]; . != $vm))) and
  all((.protectedInputs // {} | .[]);
    . as $input |
    if ($scope | map(select(.kind == $input.owner.kind and .id == $input.owner.id)) | length) > 0
    then all(($input.consumers // [])[]; . as $consumer |
      ($scope | map(select(.kind == $consumer.kind and .id == $consumer.id)) | length) > 0)
    else true end)
' >/dev/null
```

Delete the VM and firewall. The primary IPs created by this recipe have auto-delete enabled and are removed with the VM; verify their absence below.

```bash
hcloud server delete "$ID"
hcloud firewall delete "$FIREWALL_ID"

# Verify absence before removing the installation records.
hcloud server list --output json | jq -e --arg id "$ID" 'all(.[]; (.id | tostring) != $id)'
hcloud primary-ip list --output json | jq -e --arg v4 "$IPV4_ID" --arg v6 "$IPV6_ID" \
  'all(.[]; (.id | tostring) != $v4 and (.id | tostring) != $v6)'
hcloud firewall list --output json | jq -e --arg id "$FIREWALL_ID" 'all(.[]; (.id | tostring) != $id)'

yq -i '
  [(.deployments // {} | to_entries | .[] | select(.value.cluster == strenv(CLUSTER_ID)) | .key)] as $retired |
  ([{"kind": "cluster", "id": strenv(CLUSTER_ID)}, {"kind": "vm", "id": strenv(VM_ID)}] +
    ($retired | map({"kind": "deployment", "id": .}))) as $scope |
  del(.sshAccess.endpoints[] | select(.owner.kind == "vm" and .owner.id == strenv(VM_ID))) |
  del(.protectedInputs[] | select(.owner as $owner |
    $scope | map(select(.kind == $owner.kind and .id == $owner.id)) | length > 0)) |
  del(.protectedInputs[].consumers[] | select(. as $consumer |
    $scope | map(select(.kind == $consumer.kind and .id == $consumer.id)) | length > 0)) |
  del(.protectedInputs[].consumers | select(length == 0)) |
  del(.storage[] | select(.deployment as $id | $retired | map(select(. == $id)) | length > 0)) |
  del(.tls[] | select(.cluster == strenv(CLUSTER_ID))) |
  del(.operations.deployments[] | select(key as $id | $retired | map(select(. == $id)) | length > 0)) |
  (.operations.recovery.points | select(. != null)) |= with_entries(
    .value |= with_entries(select(
      .value.deployment as $source | $retired | map(select(. == $source)) | length == 0)) |
    select(.value | length > 0)) |
  del(.operations.deployments | select(length == 0), .operations.recovery.points | select(length == 0)) |
  del(.operations.recovery | select(length == 0)) |
  del(.operations | select(length == 0)) |
  del(.deployments[] | select(.cluster == strenv(CLUSTER_ID))) |
  del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])
' "$VALUES"
cd "$WORK_DIR"
```

The selected cluster, VM and deployments and their resource-bound SSH, protected-input, storage and TLS selections are removed from `installation.yaml`. Surviving owners retain their unrelated consumers; an emptied consumer list is omitted. Recovery points referencing removed deployments are cleared from inventory, not from backup storage. Shared SSH identities, providers, networks, service configuration and other bindings remain. This does not delete encrypted entries, their history, local protected files or stored backups; their disposal requires a separate retention decision.
