# Hetzner single-node VM

Provision one Debian 13 amd64 VM with a dedicated firewall, then hand it to K3s. Start in the [selected installation root](../README.md#select-the-installation-for-the-new-cluster) with workstation Bash, its root `.envrc` loaded, the [Hetzner tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#hetzner-operations) and authority to create the VM, primary IPs and firewall in the selected project.

For an existing VM, use the retained IDs and [selected provider access](#selected-provider-access). For address changes use [the firewall update](#if-your-public-ip-changed); for disposal use [cluster removal](#remove-the-selected-cluster). Do not register or create again for either task.

## Register the Hetzner project

Inspect the recorded providers:

```bash
yq '.providers // {}' "$VALUES"
```

If the intended project is recorded, keep that entry and credential binding and skip registration. Otherwise select an unused entry name, the project and one supplied token reference. The example uses an existing encrypted `passEntry`. For independent access set `HETZNER_CREDENTIAL` to `{"file":"/absolute/path/to/provider-token"}` or `{"environment":"ACME_HETZNER_TOKEN"}` before running the block.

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

`HETZNER_PROJECT` records the intended project. The token determines which project `hcloud` actually reaches; recording a name does not verify its scope.

## Selected provider access

At the next prompt in the selected cluster's `base/` directory, direnv reads that VM's provider credential into `HCLOUD_TOKEN`. A `passEntry` needs `pass` and the configured sibling store; a token `file` may be absolute or installation-relative. An `environment` source must be separately supplied, not `HCLOUD_TOKEN`. The loader rereads the source on inventory reload and selects no provider token outside machine scope.

The loader uses `HCLOUD_CONFIG=/dev/null`, clears inherited context, endpoint and default SSH-key choices, and preserves native operation preferences, `GNUPGHOME` and the SSH agent. On missing, invalid or undecryptable credentials, fix the selected source and reload direnv. Provider access does not fall back to another project, and Kubernetes and SSH remain independent.

## Define the new cluster

Choose unused cluster and VM IDs and directories, following the [new-VM naming convention](../README.md#choose-the-provider), and select the location and size. Set `CLUSTER_PROVIDER` to the registered entry above. For example, a second cluster may use `cluster-2` and `vm-2`.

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

Add the cluster and administration context files:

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

At the next prompt, `base/.envrc` loads the selected provider. Run creation only for a new VM and firewall; reconcile any partial provider results before retrying.

## Create the VM with Hetzner

From `base/` after activation, check the selected reference and confirm that the token was issued for the intended project. The block shows the recorded reference, not the token; nonempty is not proof of authorization:

```bash
yq '.providers[strenv(PROVIDER)] | {"scope": .scope, "credentials": .credentials}' "$VALUES"
test -n "${HCLOUD_TOKEN:-}"
```

Set `SSH_PUBLIC_KEY_FILE` to the absolute path of the executing administrator's single approved public key. Select the registered key with the same fingerprint:

```bash
: "${SSH_PUBLIC_KEY_FILE:?Supply the approved administrator public-key file}"
ssh-keygen -E md5 -lf "$SSH_PUBLIC_KEY_FILE"
hcloud ssh-key list
read -r -p 'Registered SSH key name matching the approved fingerprint: ' SSH_KEY_NAME
export SSH_KEY_NAME
hcloud ssh-key describe "$SSH_KEY_NAME"
```

Require matching fingerprints. Check the prepared agent with `ssh-add -E md5 -l`. For independent private-key access instead, set `SSH_PRIVATE_KEY_FILE` to the approved existing absolute path and check it with `ssh-keygen -E md5 -lf "$SSH_PRIVATE_KEY_FILE"`. Do not substitute or create a key if the approved identity is unavailable.

For each additional approved administrator, match their public key to a registered key and repeat `--ssh-key` for its name in `hcloud server create`.

Inspect the selected size/location and confirm that the derived server name `$VM_NAME` is unused:

```bash
hcloud server-type describe "$SERVER_TYPE"
hcloud location describe "$LOCATION"
hcloud server list
```

Confirm the authorized policy: TCP 22/6443 from your current public IPv4 only; TCP 80/443 from public IPv4/IPv6 clients. Create and immediately record the dedicated firewall:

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

Continue at the next prompt to load observed IDs. If a VM, primary IP or firewall was created but not recorded, reconcile the returned resources before continuing. Do not repeat creation to resolve an uncertain result.

## Prepare SSH access

On the workstation, derive the address and inspect the retained provider resource:

```bash
export HOST SSH_USER=root
HOST=$(yq -er '.vms[strenv(VM_ID)].observed.primaryIPv4.address' "$VALUES")
hcloud server describe "$ID"
```

Match the displayed ID, name and address to the record. Complete [Retain guest SSH connection inputs](../README.md#retain-guest-ssh-connection-inputs), then resume here at the next prompt. Under the [installation SSH trust policy](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#native-installation-ssh), OpenSSH records the first host key it sees (trust on first use, TOFU).

```bash
ssh -F "$WORK_DIR/ssh.config" -S none "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

SSH may not be ready immediately after creation. If the connection is refused or times out, inspect `hcloud server describe "$ID"` and `hcloud firewall describe "$FIREWALL_ID"`, allow the guest to finish booting and reconnect. Investigate authentication or host-key errors rather than resetting trust.

## Verify the provider

In the provider `base/` directory, after its [selected provider access](#selected-provider-access) has loaded:

```bash
hcloud server describe "$ID"
hcloud firewall describe "$FIREWALL_ID"
ssh -F "$WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" 'bash -se' <<'REMOTE'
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
test "$(ssh -F "$WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s)" = "$VM_NAME"
```

Require Debian 13 amd64, the retained VM hostname and expected addresses, compute and disk capacity. Allow room for the applications, images and reconstruction staging. Verify DNS and HTTPS egress for Debian, K3s, image registries and charts, plus any application-specific dependencies.

Require the dedicated firewall to be attached to this VM and to enforce the policy above. No other attached rule may expose the API.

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

Require TCP 22/6443 to allow only your new IPv4/32. Return to cluster scope with `cd ..`, then continue at the next prompt with the Operator manual's [daily operation](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#daily-operation).

## Remove the selected cluster

This procedure removes one fully provisioned cluster's VM, primary IPs and dedicated firewall. Complete [Base's removal prerequisites](../README.md#remove-the-selected-cluster) before entering machine scope.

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

Confirm the VM, IPs and firewall are the recorded managed resources, with no other consumers, and that every displayed deployment is retired with its data disposition settled.

Prevent concurrent changes to the inventory and Hetzner resources until cleanup finishes. Stop unless the selected server is the cluster's only node. If a surviving resource still uses credentials owned by a resource you plan to delete, resolve that dependency first; do not silently transfer ownership.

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

After successful absence checks, the record update removes the selected cluster, VM and deployments, their scoped bindings and recovery-point references, preserving unrelated entries and consumers. It does not erase encrypted entries, local protected files, stored backups or their history. Those require a separate retention decision.
