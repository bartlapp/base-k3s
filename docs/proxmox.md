# Provide a Debian VM with Proxmox VE

This path creates one Debian 13 amd64 VM on an existing Proxmox VE 9 node, then hands it to the [shared K3s procedure](k3s.md#install-k3s). It does not install or reconfigure the hypervisor, its bridge, router, DNS or storage pool. A second Proxmox node does not imply a shared Kubernetes cluster.

## Prerequisites

Start with [Get the Base recipe](../README.md#get-the-base-recipe) and select the installation through the README. Use workstation Bash with direnv hooked into the shell, jq, Mike Farah yq, Node.js and OpenSSH. All blocks below run on the workstation; remote work is an explicit SSH command or heredoc. Keep `BASE_REPO`, `WORK_DIR` and `VALUES` from that preparation. After changing context directories, continue at the next prompt so direnv loads the selected context.

Use an existing Proxmox VE 9 host with working package repositories, VM/Cloud-Init storage, a bridge and sufficient capacity. Use its root SSH configuration with the authorized identity, normal OpenSSH known-hosts defaults and `StrictHostKeyChecking ask`, without host-key algorithm pinning. Match the intended provider endpoint, then accept the first presented host key interactively through the [Operator manual's global TOFU procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#native-installation-ssh). Do not export host keys or retain extra trust files; stop on changed-key warnings without resetting trust. The connection checks below disable sharing so they test independent access.

For routed LAN access, establish the workstation and guest routes, IPv4 forwarding and permitted administration/client networks. Guest networking must not overlap K3s's Pod or Service ranges. If upstream rules do not enforce the chosen access policy, use the [guest-local policy](#enforce-the-selected-lan-only-guest-policy) below; this recipe does not reconfigure the host or router.

The guest needs DNS and HTTPS egress for packages and images. LAN-only services can use DNS-01 or supplied certificates through their application procedures; installing cert-manager does not issue certificates.

## Register the Proxmox node

Inspect `.providers` in the retained record. Reuse an existing entry for this node; do not overwrite it. For a new binding, choose the node's actual name, SSH host/alias and absolute SSH configuration path:

```bash
export PROVIDER_ENTRY=proxmox
export PVE_NODE=pve1
export PVE_SSH_HOST=root@pve.example.net
export PVE_SSH_CONFIG="$HOME/.ssh/proxmox-admin.config"

test -r "$PVE_SSH_CONFIG"
ssh -F "$PVE_SSH_CONFIG" -S none "$PVE_SSH_HOST" true
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" 'id -u; hostname -s; pveversion'
yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "proxmox", "scope": {"node": strenv(PVE_NODE), "sshHost": strenv(PVE_SSH_HOST)},
  "credentials": {"file": strenv(PVE_SSH_CONFIG)}
}' "$VALUES"
```

Require UID 0, the selected node name and the supported Proxmox version. A successful shared-socket login is not independent key access. No private key is copied to Proxmox. Preserve the SSH authentication identity independently of the VM and its future applications; host trust remains in the operator's normal known_hosts.

### Retain provider SSH inputs

For the inventory-backed path, record the already verified administrative endpoint so a fresh checkout can reconstruct its native config. Select the approved public authentication key file. Use a distinct identity/endpoint name if another administrator identity is already retained. The standalone supplied-config path remains supported without these bindings.

```bash
set -euo pipefail
export PVE_PUBLIC_KEY_FILE="$HOME/.ssh/proxmox-admin.pub"
export PVE_IDENTITY=proxmox-administrator
export PVE_ENDPOINT=proxmox-administration
export PVE_PRIVATE_KEY_FILE=  # Agent-only; otherwise the approved existing absolute private-key path.
PVE_SSH_HOST=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].scope.sshHost' "$VALUES")
PVE_SSH_CONFIG=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].credentials.file' "$VALUES")
if [[ "$PVE_SSH_CONFIG" != /* ]]; then PVE_SSH_CONFIG="$WORK_DIR/$PVE_SSH_CONFIG"; fi
PVE_EFFECTIVE=$(ssh -G -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST")
export PVE_HOST PVE_USER PVE_PORT PVE_PUBLIC_KEY
PVE_HOST=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "hostname" {print $2}')
PVE_USER=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "user" {print $2}')
PVE_PORT=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "port" {print $2}')
PVE_PUBLIC_KEY=$(cat "$PVE_PUBLIC_KEY_FILE")
yq -e '.sshAccess.identities[strenv(PVE_IDENTITY)] == null' "$VALUES" >/dev/null
yq -e '.sshAccess.endpoints[strenv(PVE_ENDPOINT)] == null' "$VALUES" >/dev/null
yq -i '
  .sshAccess.identities[strenv(PVE_IDENTITY)] = {
    "publicKey":strenv(PVE_PUBLIC_KEY),"publicKeyFile":"proxmox-administrator.pub"} |
  .sshAccess.endpoints[strenv(PVE_ENDPOINT)] = {
    "owner":{"kind":"provider","id":strenv(PROVIDER_ENTRY)},
    "aliases":[strenv(PVE_ENDPOINT)],"host":strenv(PVE_HOST),"user":strenv(PVE_USER),
    "port":env(PVE_PORT),"identity":strenv(PVE_IDENTITY),
    "configFile":"proxmox-admin.config"} |
  .providers[strenv(PROVIDER_ENTRY)].scope.sshHost = strenv(PVE_ENDPOINT) |
  .providers[strenv(PROVIDER_ENTRY)].credentials.file = "proxmox-admin.config"
' "$VALUES"
if [ -n "$PVE_PRIVATE_KEY_FILE" ]; then
  [[ "$PVE_PRIVATE_KEY_FILE" == /* ]] && test -f "$PVE_PRIVATE_KEY_FILE"
  yq -i '.sshAccess.identities[strenv(PVE_IDENTITY)].privateKeyFile = strenv(PVE_PRIVATE_KEY_FILE)' "$VALUES"
fi
unset PVE_PUBLIC_KEY
direnv reload
```

At the next prompt, read the selected alias with `PVE_SSH_HOST=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].scope.sshHost' "$VALUES")`, then verify `ssh -F "$WORK_DIR/proxmox-admin.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" 'id -u; hostname -s'`. The existing agent must contain the matching authorized identity; if a separately retained private key is deliberately used instead, explicitly retain only its local absolute `privateKeyFile` reference. Do not copy private keys into the installation. Ignore these generated files in installation Git. Refuse unexplained key changes, missing trust and conflicting existing bindings; do not overwrite another endpoint to continue.

## Select the image and define the VM

Choose an unused `cluster-N` key and installation-local VM identifier, an existing provider entry and the machine/network inputs. Follow the [new-VM naming convention](../README.md#choose-the-provider); the examples describe a routed LAN. Size RAM/disk for the workload and capture/restore headroom.

```bash
export NEW_CLUSTER_ID=cluster-1
export NEW_VM_ID=vm-1
export CLUSTER_PROVIDER=proxmox
export NEW_VMID=100
export VM_CORES=4
export VM_MEMORY_MIB=10240
export VM_DISK_GIB=200
export VM_STORAGE=local-zfs
export VM_BRIDGE=vmbr0
export VM_IPV4_CIDR=10.10.10.10/24
export VM_GATEWAY=10.10.10.1
export VM_DNS=192.168.178.1
export ALLOWED_IPV4_CIDRS='["192.168.178.0/24","10.10.10.0/24"]'
export SSH_IDENTITY_FILE="$HOME/.ssh/installation-admin"
export SSH_PUBLIC_KEY_FILE="$WORK_DIR/administrator.pub"
ssh-keygen -y -f "$SSH_IDENTITY_FILE" > "$SSH_PUBLIC_KEY_FILE"
ssh-keygen -lf "$SSH_PUBLIC_KEY_FILE"
```

Compare the displayed fingerprint with the approved administrator identity. For an agent-only identity, save just its approved public key from `ssh-add -L` instead of running `ssh-keygen -y`, then set `SSH_IDENTITY_FILE="$SSH_PUBLIC_KEY_FILE"` so the initial native config selects that agent identity. Do not copy every agent key into the guest.

Resolve Debian's current official genericcloud amd64 image once, retaining its dated URL and upstream SHA-512. This metadata is obtained through verified official HTTPS; it is not a claim of detached-signature verification. Resumption uses the retained image, not `latest` again.

```bash
[[ "$NEW_CLUSTER_ID" =~ ^cluster-([1-9][0-9]*)$ ]]
IMAGE_SELECTION=$(curl --fail --silent --show-error --proto '=https' \
  https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.json |
  jq -ce '[.items[] | select(.kind == "Upload" and
    .metadata.labels["upload.cloud.debian.org/image-format"] == "qcow2" and
    .metadata.labels["debian.org/arch"] == "amd64" and
    .metadata.labels["debian.org/release"] == "trixie" and
    .metadata.labels["cloud.debian.org/vendor"] == "genericcloud") |
    {ref: .data.ref, digest: .metadata.annotations["cloud.debian.org/digest"]}] |
    if length == 1 then .[0] else error("Expected one official qcow2 image") end')
IMAGE_REF=$(jq -er '.ref | select(test("^trixie/[0-9]{8}-[0-9]+/debian-13-genericcloud-amd64-[0-9]{8}-[0-9]+\\.qcow2$"))' <<< "$IMAGE_SELECTION")
export IMAGE="https://cloud.debian.org/images/cloud/$IMAGE_REF"
export IMAGE_SHA512
IMAGE_SHA512=$(jq -er '.digest' <<< "$IMAGE_SELECTION" | node -e '
  let value=""; process.stdin.on("data",x=>value+=x); process.stdin.on("end",()=>{
    value=value.trim(); if(!value.startsWith("sha512:")) process.exit(1);
    const bytes=Buffer.from(value.slice(7),"base64"); if(bytes.length!==64) process.exit(1);
    console.log(bytes.toString("hex"));
  });')
yq -i '
  .vms[strenv(NEW_VM_ID)] = {
    "provider": strenv(CLUSTER_PROVIDER), "ownership": "managed",
    "configuration": {
      "name": (strenv(CUSTOMER_ID) + "-c" + (strenv(NEW_CLUSTER_ID) | sub("^cluster-"; "")) + "n1"),
      "image": strenv(IMAGE), "imageSHA512": strenv(IMAGE_SHA512),
      "vmid": env(NEW_VMID), "cores": env(VM_CORES), "memoryMiB": env(VM_MEMORY_MIB),
      "diskGiB": env(VM_DISK_GIB), "storage": strenv(VM_STORAGE), "bridge": strenv(VM_BRIDGE),
      "ipv4CIDR": strenv(VM_IPV4_CIDR), "gatewayIPv4": strenv(VM_GATEWAY), "dnsServer": strenv(VM_DNS),
      "allowedIPv4CIDRs": (strenv(ALLOWED_IPV4_CIDRS) | from_json)
    }
  } |
  .clusters[strenv(NEW_CLUSTER_ID)] = {
    "management": "self-managed", "ownership": "managed",
    "configuration": {"distribution": "k3s"},
    "nodes": {(strenv(NEW_VM_ID)): {"role": "server"}},
    "kubeconfig": {"context": (strenv(CUSTOMER_ID) + "-" + strenv(INSTALLATION_ID) + "-" + strenv(NEW_CLUSTER_ID))}
  }' "$VALUES"
mkdir -p "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
cat > "$WORK_DIR/clusters/$NEW_CLUSTER_ID/.envrc" <<'EOF'
source_env ../../.envrc
load_cluster "${PWD##*/}"
EOF
cat > "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base/.envrc" <<'EOF'
source_env ../.envrc
load_proxmox
EOF
direnv allow "$WORK_DIR/clusters/$NEW_CLUSTER_ID"
direnv allow "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
cd "$WORK_DIR/clusters/$NEW_CLUSTER_ID/base"
```

Validate the record with the matching [installation schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record) before provisioning. Older schema revisions without Proxmox support are not compatible merely because they also say version 1.

## Prepare the host operation

At the next prompt, read the selected VM settings:

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].configuration.vmid' "$VALUES")
VM_NAME=$(yq -er '.vms[strenv(VM_ID)].configuration.name' "$VALUES")
CORES=$(yq -er '.vms[strenv(VM_ID)].configuration.cores' "$VALUES")
MEMORY=$(yq -er '.vms[strenv(VM_ID)].configuration.memoryMiB' "$VALUES")
DISK=$(yq -er '.vms[strenv(VM_ID)].configuration.diskGiB' "$VALUES")
STORAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.storage' "$VALUES")
BRIDGE=$(yq -er '.vms[strenv(VM_ID)].configuration.bridge' "$VALUES")
IP_CIDR=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR' "$VALUES")
GATEWAY=$(yq -er '.vms[strenv(VM_ID)].configuration.gatewayIPv4' "$VALUES")
DNS=$(yq -er '.vms[strenv(VM_ID)].configuration.dnsServer' "$VALUES")
HOST=${IP_CIDR%/*}
export PVE_RUN="/run/bartl-base-$REQUESTED_VMID"
```

### Capacity and VMID

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "hostname -s; nproc; free -h; pvesm status --storage '$STORAGE'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Require the selected node, active storage and an unused VMID. Leave physical RAM and disk headroom for Proxmox, other guests and capture/restore. Thin provisioning does not supply physical capacity.

### Guest address

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "ip -br address; bridge link show master '$BRIDGE'; ip -4 neigh show dev '$BRIDGE'"
```

Check the chosen address against the segment's static/DHCP inventory. For an empty isolated bridge, confirm there are no attached guests or host addresses using it. If other guests are attached, inspect their network configuration through `qm config <VMID>` or `pct config <CTID>`. An empty neighbor cache or failed ping alone does not establish that the address is free.

### Routes

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "ip -4 route; sysctl net.ipv4.ip_forward; ip -4 route get '$HOST'; ip -4 route get '$DNS'; ip -4 route get 1.1.1.1"
```

The guest address must route through the selected bridge, with IPv4 forwarding enabled (`1`) and working upstream routes to DNS and the Internet.

On the workstation, inspect the route to the guest: `route -n get "$HOST"` on macOS, or `ip -4 route get "$HOST"` on Linux. It must use the intended router or hypervisor, not an unrelated VPN.

### Admission policy

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  'nft list ruleset; iptables-save; ip6tables-save'
```

Compare the effective rules with the selected administration/client networks, including IPv6. If upstream rules do not enforce that boundary, apply the agreed guest-local policy below before K3s. Do not change host/router rules as part of this recipe.

### Stage the administrator public key

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "install -d -m 0700 '$PVE_RUN'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/administrator.pub'" < "$SSH_PUBLIC_KEY_FILE"
```

Only the selected public key is copied. `/run` is temporary: after a host restart, repeat this staging step if preparation is incomplete, not VM creation or disk import.

## Download and verify the guest image

Download the selected dated image to a separate cache on Proxmox:

```bash
IMAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.image' "$VALUES")
IMAGE_SHA512=$(yq -er '.vms[strenv(VM_ID)].configuration.imageSHA512' "$VALUES")
IMAGE_FILE="/var/lib/vz/template/iso/bartl-base/${IMAGE##*/}"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'install -d -m 0700 /var/lib/vz/template/iso/bartl-base'
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "curl --fail --location --proto '=https' --tlsv1.2 '$IMAGE' -o '$IMAGE_FILE.part'"
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE.part" |
  ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'sha512sum -c -'
```

Require checksum `OK`. Only then move the completed download into the cache:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "mv '$IMAGE_FILE.part' '$IMAGE_FILE'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qemu-img info '$IMAGE_FILE'"
```

Check that `qemu-img info` reports qcow2, no backing file and a virtual size no larger than the selected VM disk. Do not import an image with an unexpected checksum, format or backing-file dependency.

## Create and record the VM

Create the empty VM without starting it. Recheck that the selected VMID is free; `qm create` also refuses an occupied ID:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Then create it and save the native result:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "qm create '$REQUESTED_VMID' --name '$VM_NAME' --ostype l26 --cpu host --cores '$CORES' \
    --memory '$MEMORY' --balloon 0 --net0 'virtio,bridge=$BRIDGE' \
    --scsihw virtio-scsi-pci --serial0 socket --vga serial0 --onboot 0 &&
   pvesh get '/nodes/$PVE_NODE/qemu/$REQUESTED_VMID/config' --output-format json > '$PVE_RUN/created.json'"
```

Retain the returned identity before importing disks or starting the VM:

```bash
CREATED=$(ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "cat '$PVE_RUN/created.json'")
export OBSERVED
OBSERVED=$(jq -ce --argjson vmid "$REQUESTED_VMID" '{vmid: $vmid, name: .name,
  smbiosUUID: (.smbios1 | capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid)}' <<< "$CREATED")
yq -i '.vms[strenv(VM_ID)].observed = (strenv(OBSERVED) | from_json)' "$VALUES"
```

If creation or recording is interrupted, inspect the native VM and the retained result before continuing. Never create a second VM to hide an uncertain first result. The selected VMID is not sufficient proof that a later VM occupying that ID is ours; retain and compare its UUID.

Before disk import, compare the live configuration with the retained identity:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

Compare the native UUID with the retained UUID; stop on mismatch or a failed query. With concurrent provider edits excluded, verify the cached image again and import the disk:

```bash
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" |
  ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'sha512sum -c -'
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "qm set '$REQUESTED_VMID' --scsi0 '$STORAGE:0,import-from=$IMAGE_FILE,discard=on'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm disk resize '$REQUESTED_VMID' scsi0 '${DISK}G'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "qm set '$REQUESTED_VMID' --ide2 '$STORAGE:cloudinit' --boot order=scsi0 \
    --ciuser debian --sshkeys '$PVE_RUN/administrator.pub' \
    --ipconfig0 'ip=$IP_CIDR,gw=$GATEWAY' --nameserver '$DNS'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm cloudinit dump '$REQUESTED_VMID' network; qm config '$REQUESTED_VMID'"
```

Check the disk, boot order, administrator and network settings, then start the VM:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm start '$REQUESTED_VMID'"
```

`ciuser=debian` uses the image's administrator with passwordless sudo; no guest password is set and no private SSH key enters Cloud-Init. Default native Cloud-Init package upgrades are left enabled, so first boot requires working guest DNS/egress. If an import, disk resize or configuration step fails, inspect the stopped VM's disks/configuration before resuming the missing step. Do not repeat imports blindly or destroy an unrelated volume. `qm terminal <VMID>` and the Proxmox console are the initial diagnostic paths if the guest cannot be reached.

## Verify guest access and hand over

On the workstation, derive the address from the selected input and create the guest SSH binding. This is separate from the hypervisor's identity:

```bash
HOST=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR | split("/") | .[0]' "$VALUES")
UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
cat > "$CLUSTER_WORK_DIR/ssh.config" <<EOF
Host $CLUSTER_ID-node1
    HostName $HOST
    User debian
    IdentityFile "$SSH_IDENTITY_FILE"
    IdentitiesOnly yes
    StrictHostKeyChecking ask
EOF
```

Confirm VMID, UUID, configured address and MAC through native Proxmox state before first trust:

```bash
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'; ip -4 neigh show to '$HOST'; qm cloudinit dump '$REQUESTED_VMID' network"
printf 'Retained UUID: %s; address: %s\n' "$UUID" "$HOST"
```

Compare UUID, address and MAC with the retained record. Stop on any mismatch. Connect interactively and accept the first presented host key using the global TOFU procedure linked above. Acceptance writes only to the operator's normal `~/.ssh/known_hosts`; unexplained changed keys must fail:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o ConnectTimeout=10 \
  "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

If `cloud-init status --wait` returns 2, inspect its degraded completion before continuing:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" \
  'cloud-init status --long; sudo -n tail -n 60 /var/log/cloud-init-output.log'
```

An empty `errors` list with only the Proxmox-generated deprecated string `user` warning is not a failed guest installation; continue with the checks below on the same VM/disks. Other errors or incomplete modules require diagnosis at their owner before proceeding. Never reinitialize Cloud-Init or replace the VM merely to clear a warning.

### Guest identity and administrator access

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" \
  'cat /etc/os-release; uname -m; sudo -n id -u'
test "$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s)" = "$VM_NAME"
```

Require Debian 13, `x86_64`, UID `0` from sudo and the recorded VM name as the guest hostname. A failed check blocks K3s installation.

Retain the public authentication identity and connection metadata through [Retain guest SSH connection inputs](../README.md#retain-guest-ssh-connection-inputs), using `export SSH_USER=debian`. Complete its reload and batch hostname check before K3s. The generated cluster-local SSH config preserves the normal package interface; the root Include additionally supplies the short alias.

### Guest network and egress

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  "ip -br -4 address; ip -4 route; ip -4 route get '$DNS'; resolvectl status"
```

Compare the guest address, default gateway and DNS server with the selected values. Then check actual resolution and verified HTTPS:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'getent ahostsv4 deb.debian.org'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io'
```

Require resolved addresses and a successful HTTPS response. Diagnose failure at the guest/router boundary; host connectivity alone does not establish guest egress.

### Guest capacity

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'df -h /; free -h'
```

Check that the root filesystem has grown to the selected disk and that RAM/disk headroom is sufficient for the workload.

### Enforce the selected LAN-only guest policy

For a new guest requiring LAN-only admission, install the table below using the approved `configuration.allowedIPv4CIDRs`. It filters incoming uplink traffic before DNAT, so the boundary also covers K3s ServiceLB/NodePort traffic. Pod interfaces and K3s-owned rules remain untouched. Unsolicited IPv6 is denied; established replies allow DNS/HTTPS egress.

For an existing policy, use [Check and maintain guest admission](#check-and-maintain-guest-admission) instead of repeating installation.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n apt-get update && sudo -n apt-get install -y --no-install-recommends nftables jq'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl show nftables.service --property=UnitFileState,ActiveState'
```

Require `UnitFileState=disabled` and `ActiveState=inactive`. If not, inspect its rule ownership before proceeding; do not globally flush or blindly disable it.

#### Write the guest table

Read the approved CIDRs from provider context and render the table:

```bash
ALLOWED_IPV4_CIDRS=$(yq -o=json '.vms[strenv(VM_ID)].configuration.allowedIPv4CIDRs' "$VALUES" |
  jq -er 'select(type == "array" and length > 0) | join(",")')
UPLINK=$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  "ip -j -4 route get 1.1.1.1 | jq -er '.[0].dev'")
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n tee /etc/bartl-base-lan.nft >/dev/null' <<EOF
add table inet bartl_base
flush table inet bartl_base
table inet bartl_base {
  counter denied_uplink {}
  chain ingress {
    type filter hook prerouting priority mangle; policy accept;
    iifname "$UPLINK" ct state established,related accept
    iifname "$UPLINK" ip saddr {$ALLOWED_IPV4_CIDRS} accept
    iifname "$UPLINK" counter name denied_uplink drop
  }
}
EOF
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft --check --file /etc/bartl-base-lan.nft'
```

#### Start the guest policy

After successful syntax validation, install and start its service:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n tee /etc/systemd/system/bartl-base-lan.service >/dev/null' <<'UNIT'
[Unit]
Description=Guest LAN-only ingress admission
Wants=network-pre.target
Before=network-pre.target k3s.service
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft --file /etc/bartl-base-lan.nft
ExecReload=/usr/sbin/nft --file /etc/bartl-base-lan.nft

[Install]
WantedBy=multi-user.target
UNIT
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n systemctl daemon-reload && sudo -n systemctl enable --now bartl-base-lan.service'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl is-active bartl-base-lan.service; sudo -n nft list table inet bartl_base'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io'
```

Require an active service, the selected uplink/CIDRs in the live table and working SSH/HTTPS egress. The table loads before network startup and K3s. It replaces only its own rules, not the global ruleset.

### Enable automatic startup and continue

Keep automatic startup disabled while preparing or diagnosing the guest. After guest access, egress and the selected guest policy above succeed, enable it for the prepared VM from the workstation, checking the retained native identity first. K3s follows afterward:

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].observed.vmid' "$VALUES")
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm config '$REQUESTED_VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

Compare the native UUID with the retained UUID; stop on mismatch or a failed query. With concurrent provider edits excluded:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm set '$REQUESTED_VMID' --onboot 1"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm config '$REQUESTED_VMID'"
```

Require `onboot: 1` in the returned native configuration. After the actual guest address agrees with the selected address, record that observation and the API endpoint which the next procedure will establish:

```bash
export HOST
yq -i '.vms[strenv(VM_ID)].observed.ipv4 = strenv(HOST) |
  .clusters[strenv(CLUSTER_ID)].observed.api.endpoint = ("https://" + strenv(HOST) + ":6443")' "$VALUES"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
```

At the next prompt, follow [Install K3s](k3s.md#install-k3s). This cluster scope clears Proxmox fields. The common procedure consumes the retained API address, guest SSH binding and declared environment, not hypervisor access or credentials. An endpoint recorded before bootstrap is a target binding, not a claim that the API is already running.

## Check and maintain guest admission

After K3s exposes services, verify SSH/API access from an approved administration source and HTTP/HTTPS from an approved client through the real LAN route. From an available source outside the admitted CIDRs, verify that new connections are denied; inspect the guest counter alongside that attempt. If no such source is available, state that the denied path has not been exercised rather than inferring it from an allowed connection.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl show nftables.service bartl-base-lan.service --property=Id,UnitFileState,ActiveState'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft list table inet bartl_base; ip -6 address; ip -6 route'
```

For the guest-owned policy, require `nftables.service` disabled/inactive and `bartl-base-lan.service` enabled/active, with the selected uplink/CIDRs in the live table. Repeat after a planned guest reboot; do not reboot as part of routine inspection. The `denied_uplink` counter includes all dropped uplink traffic, not just a particular test. These rules deny new IPv6 uplink traffic, including DNAT services, but cannot distinguish WAN traffic whose source an upstream NAT rewrites to an admitted LAN address.

To reload unchanged configuration, run these commands through the retained guest SSH account:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft --check --file /etc/bartl-base-lan.nft && sudo -n systemctl reload bartl-base-lan'
```

Reload replaces only this table and resets its counter. Stopping the oneshot service does not remove its rules. For an approved CIDR change, enter provider context with `cd "$CLUSTER_WORK_DIR"` and continue at the next prompt. Update `vms.<VM_ID>.configuration.allowedIPv4CIDRs` in `installation.yaml`, repeat [Write the guest table](#write-the-guest-table), then run the reload command above and check access. Do not reinstall the service or maintain a second desired policy in the guest file.

## Resume and inspect the machine

Ordinary Kubernetes/application work uses [Work with an existing cluster](../README.md#work-with-an-existing-cluster), without Proxmox credentials. To inspect the provider-owned machine, enter its `base/` directory and continue at the next prompt so `load_proxmox` selects the retained provider and observed VMID. Do not resolve a new image or replay creation.

```bash
cd "$CLUSTER_WORK_DIR"
```

At the next prompt:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm status '$VMID'; qm config '$VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

An absent VM or UUID mismatch stops management. Reconcile ownership with the provider before changing records. Host, bridge, storage pools and other guests remain outside this VM's disposal authority.

## Remove the selected cluster

This deletes the selected managed VM and its attached VM-owned disks, including node-local application state. First retire or remove its applications, settle backups and retained inputs, close/remove its service access and DNS, and approve this exact loss. Do not stop or delete the Proxmox host, its shared bridge, pool or unrelated guests.

Enter provider scope and run the live UUID check in **Resume and inspect the machine**. Inspect the selected record, dependent deployments and native disks/snapshots:

```bash
yq -e '.clusters[strenv(CLUSTER_ID)].ownership == "managed" and
  .vms[strenv(VM_ID)].ownership == "managed"' "$VALUES" >/dev/null
yq '{"cluster": .clusters[strenv(CLUSTER_ID)], "vm": .vms[strenv(VM_ID)],
  "deployments": (.deployments // {} | with_entries(select(.value.cluster == strenv(CLUSTER_ID))))}' "$VALUES"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm config '$VMID'; qm listsnapshot '$VMID'"
```

Confirm every attached disk belongs to this VM and may be destroyed. Native `qm destroy` removes attached disks; do not attach shared/external volumes to this profile and then assume the ownership field protects them. For interrupted preparation, inventory unused/imported volumes separately and authorize their disposal explicitly; do not use a blanket purge of matching volume names.

Exclude concurrent inventory/provider changes until cleanup is complete. Before shutdown or deletion, check the single-node scope and protected-input consumers. A credential owned by a retiring VM, cluster or deployment must have no surviving consumers. Stop and settle that dependency explicitly; do not delete the binding or silently transfer ownership.

```bash
set -euo pipefail
# Guard the selected removal scope before provider deletion.
yq -o=json '.' "$VALUES" | jq -e --arg cluster "$CLUSTER_ID" --arg vm "$VM_ID" '
  . as $record |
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
    else true end) and
  all((.operations.recovery.handoffs // {} | .[] | select(.retirementMethod == "ordinary-stop"));
    .source as $source |
    if ($retired | map(select(. == $source)) | length) > 0 then
      $record.deployments[$source] as $deployment |
      $record.clusters[$deployment.cluster] as $sourceCluster |
      $deployment.observed != null and $sourceCluster.kubeconfig.context != null and
      $sourceCluster.observed.api.endpoint != null
    else true end)
' >/dev/null
```

After approval, with concurrent changes excluded:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm shutdown '$VMID' --timeout 120"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm status '$VMID'"
```

Require `status: stopped`; if shutdown failed, diagnose it rather than forcing power-off. After confirming the stopped VM's identity:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm destroy '$VMID'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Require the VM to be absent from the successfully retrieved resource list. Verify the previously inspected VM-owned volumes are absent through `pvesm list <storage>` before deleting their record; snapshots and external backups have their own disposition. A failed provider query is not absence.

Only after confirmed disposal:

```bash
yq -i '
  . as $record |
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
  (.operations.recovery.handoffs[] | select(.source as $id | $retired | map(select(. == $id)) | length > 0)) |=
    (.source as $source | $record.deployments[$source] as $deployment |
      $record.clusters[$deployment.cluster] as $cluster |
      .disposedSource = ({
        "disposedAt": (now | tz("UTC") | format_datetime("2006-01-02T15:04:05Z")),
        "cluster": $deployment.cluster, "namespace": $deployment.namespace,
        "package": $deployment.package, "context": ($cluster.kubeconfig.context // null),
        "api": ($cluster.observed.api.endpoint // null), "observed": ($deployment.observed // null)
      } | with_entries(select(.value != null)))) |
  del(.operations.recovery.handoffs[].target | select(.deployment as $id | $retired | map(select(. == $id)) | length > 0)) |
  [(.operations.recovery.handoffs // {} | to_entries | .[] |
    select(.value.disposedSource != null) |
    {"instance": .key, "point": .value.point, "source": .value.source})] as $preserved |
  (.operations.recovery.points | select(. != null)) |= with_entries(
    .key as $instance | .value |= with_entries(select(
      .key as $point | .value.deployment as $source |
      (($retired | map(select(. == $source)) | length == 0) or
        ($preserved | map(select(.instance == $instance and .point == $point and .source == $source)) | length > 0))))) |
  del(.operations.deployments | select(length == 0), .operations.recovery.handoffs | select(length == 0),
    .operations.recovery.points | select(length == 0), .operations.recovery | select(length == 0),
    .operations | select(length == 0)) |
  del(.deployments[] | select(.cluster == strenv(CLUSTER_ID))) |
  del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])' "$VALUES"
cd "$WORK_DIR"
```

The selected cluster, VM and deployments and their resource-bound SSH, protected-input, storage and TLS selections are removed from `installation.yaml`. Surviving owners retain their unrelated consumers; an emptied consumer list is omitted. For a recovery handoff, selected source-point identity and available source observations are retained as a disposal snapshot when its canonical deployment is removed. Removing a target withdraws its accepted/active target observation without declaring a new target or deleting the source record. Other points tied only to removed deployments are cleared from inventory, not from backup storage. Keep shared SSH identities, provider bindings, networks, service configuration, backup repositories and other installation entries. This does not delete encrypted entries, their history or protected local files; disposal remains a separate retention decision.

## Native references

- [Proxmox Cloud-Init support](https://pve.proxmox.com/wiki/Cloud-Init_Support)
- [Proxmox qm manual](https://pve.proxmox.com/pve-docs/qm.1.html)
- [Debian official cloud images](https://cloud.debian.org/images/cloud/trixie/)
