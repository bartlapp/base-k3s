# Provide a Debian VM with Proxmox VE

This path creates one Debian 13 amd64 VM on an existing Proxmox VE 9 node, then hands it to the [shared K3s procedure](k3s.md#install-k3s). It does not install or reconfigure the hypervisor, its bridge, router, DNS or storage pool. A second Proxmox node does not imply a shared Kubernetes cluster.

## Prerequisites

Start with [Get the Base recipe](../README.md#get-the-base-recipe) and select the installation through the README. Use workstation Bash, direnv, jq, Mike Farah yq, Node.js and OpenSSH. All blocks below run on the workstation; remote work is an explicit SSH heredoc. Keep `BASE_REPO`, `WORK_DIR` and `VALUES` from that preparation.

The selected Proxmox host must already have working package repositories, an active storage supporting VM images and Cloud-Init disks, a bridge, capacity and independently usable root SSH access. This recipe uses native `qm`/`pvesh` commands over that SSH connection, not an API token or a new management wrapper. Use a retained SSH configuration with the intended identity, verified host key and `StrictHostKeyChecking yes`; do not rely on an already authenticated ControlMaster session or change account permissions to make a preflight pass.

Choose the access policy before creation. For a routed LAN, clients and the VM need routes through the hypervisor, IP forwarding and suitable firewall rules. A host route test alone does not establish guest reachability or Internet egress. Permit SSH and the Kubernetes API only from the agreed administration sources; expose HTTP/HTTPS only to the selected service clients. Inspect existing host policy below; router login is not inherently required. If it does not establish the selected outcome, agree a guest-local policy before applying it, rather than changing the hypervisor/router or requiring their reconfiguration. Never turn off a firewall globally to make guest access work. VM and Kubernetes Pod/Service networks must not overlap routed LANs or VPNs. The common K3s recipe establishes its own supported network configuration; reconcile those ranges before proceeding.

Guest DNS must resolve package registries, Debian mirrors and eventual service names. HTTPS egress is needed for downloads. LAN-only service access does not require public HTTP-01 reachability: choose DNS-01 or supplied certificates through the application's supported interface. Installing cert-manager alone neither configures a DNS provider nor replaces a package's HTTP-01 issuer.

### Existing installation loader

Before adding Proxmox records or selectors, compare the retained root loader with the selected Base revision:

```bash
diff -u "$WORK_DIR/.envrc" "$BASE_REPO/installation.envrc" || test "$?" -eq 1
```

If it already matches, continue below. For an older, otherwise unmodified Base loader, review the change and replace it once:

```bash
test ! -e "$WORK_DIR/.envrc.before-proxmox"
cp -p "$WORK_DIR/.envrc" "$WORK_DIR/.envrc.before-proxmox"
cp "$BASE_REPO/installation.envrc" "$WORK_DIR/.envrc"
direnv allow "$WORK_DIR"
```

Continue at the next prompt. Preserve installation-specific changes when updating a customized loader rather than overwriting them with this copy block. The matching loader must include `load_proxmox` and clear its fields on provider/cluster transitions. Updating that local loader neither upgrades applications nor changes live resources.

## Register the Proxmox node

Inspect `.providers` in the retained record. Reuse an existing entry for this node; do not overwrite it. For a new binding, choose the node's actual name, SSH host/alias and absolute SSH configuration path:

```bash
export PROVIDER_ENTRY=proxmox
export PVE_NODE=pve1
export PVE_SSH_HOST=root@pve.example.net
export PVE_SSH_CONFIG="$HOME/.ssh/proxmox-admin.config"

test -r "$PVE_SSH_CONFIG"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" 'id -u; hostname -s; pveversion'
yq -e '.providers[strenv(PROVIDER_ENTRY)] == null' "$VALUES" >/dev/null
yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "proxmox", "scope": {"node": strenv(PVE_NODE), "sshHost": strenv(PVE_SSH_HOST)},
  "credentials": {"file": strenv(PVE_SSH_CONFIG)}
}' "$VALUES"
```

Require UID 0, the selected node name and the supported Proxmox version. A successful shared-socket login is not independent key access. No private key is copied to Proxmox. Preserve the SSH configuration, its authorized identity and trust independently of the VM and its future applications.

## Select the image and define the VM

Choose new installation-local VM/cluster identifiers, an existing provider entry and the approved machine/network inputs. Values below illustrate a routed LAN; they are not a reservation or a capacity recommendation. Check the actual workload and disk/Capture/restore headroom first.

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
export SSH_KEY_FINGERPRINT=SHA256:replace-with-approved-administrator-fingerprint
if test ! -f "$SSH_PUBLIC_KEY_FILE"; then
  while IFS= read -r key; do
    if test "$(ssh-keygen -lf - <<< "$key" | awk '{print $2}')" = "$SSH_KEY_FINGERPRINT"; then
      printf '%s\n' "$key" > "$SSH_PUBLIC_KEY_FILE"
      break
    fi
  done < <(ssh-add -L)
fi
ssh-keygen -lf "$SSH_PUBLIC_KEY_FILE"
```

Confirm that the chosen public key corresponds to the independently usable administrator identity. Do not copy every key from an agent into a new guest.

Resolve Debian's current official genericcloud amd64 image once, retaining its dated URL and upstream SHA-512. This metadata is obtained through verified official HTTPS; it is not a claim of detached-signature verification. Resumption uses the retained image, not `latest` again.

```bash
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
yq -e '.vms[strenv(NEW_VM_ID)] == null and .clusters[strenv(NEW_CLUSTER_ID)] == null' "$VALUES" >/dev/null
yq -i '
  .vms[strenv(NEW_VM_ID)] = {
    "provider": strenv(CLUSTER_PROVIDER), "ownership": "managed",
    "configuration": {
      "name": (strenv(INSTALLATION_ID) + "-" + strenv(NEW_CLUSTER_ID)),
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
eval "$(direnv export bash)"
```

Validate the record with the matching [installation schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record) before provisioning. Older schema revisions without Proxmox support are not compatible merely because they also say version 1.

## Prepare the host operation

Read the selected settings on the workstation. Only the chosen public key is staged in a private VM-specific directory on Proxmox; no host JSON parser or extra host package is required. The same setup block can be used after a host restart for a retained VM, but creation below must never be replayed over one.

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].configuration.vmid' "$VALUES")
[[ "$REQUESTED_VMID" =~ ^[0-9]+$ ]]
export PVE_RUN="/run/bartl-base-$REQUESTED_VMID"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "install -d -m 0700 '$PVE_RUN'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/administrator.pub'" < "$SSH_PUBLIC_KEY_FILE"
```

Read-only native checks below establish capacity, address ownership and routing. Choose physical headroom for the host and concurrent workloads, beyond this VM's RAM/disk. These illustrative reserves are not a workload-sizing recommendation.

```bash
export HOST_RESERVE_MIB=2048
export STORAGE_RESERVE_GIB=20
VM_NAME=$(yq -er '.vms[strenv(VM_ID)].configuration.name' "$VALUES")
CORES=$(yq -er '.vms[strenv(VM_ID)].configuration.cores' "$VALUES")
MEMORY=$(yq -er '.vms[strenv(VM_ID)].configuration.memoryMiB' "$VALUES")
DISK=$(yq -er '.vms[strenv(VM_ID)].configuration.diskGiB' "$VALUES")
STORAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.storage' "$VALUES")
BRIDGE=$(yq -er '.vms[strenv(VM_ID)].configuration.bridge' "$VALUES")
IP_CIDR=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR' "$VALUES")
GATEWAY=$(yq -er '.vms[strenv(VM_ID)].configuration.gatewayIPv4' "$VALUES")
DNS=$(yq -er '.vms[strenv(VM_ID)].configuration.dnsServer' "$VALUES")
printf -v NODE_Q '%q' "$PVE_NODE"
printf -v STORAGE_Q '%q' "$STORAGE"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/status --output-format json" |
  jq -e --argjson cores "$CORES" --argjson mib "$MEMORY" --argjson reserve "$HOST_RESERVE_MIB" '
    .cpuinfo.cpus >= $cores and (.memory.total - .memory.used) >= (($mib + $reserve) * 1048576)'
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/storage/$STORAGE_Q/status --output-format json" |
  jq -e --argjson gib "$DISK" --argjson reserve "$STORAGE_RESERVE_GIB" '
    .active == 1 and .enabled == 1 and (.content | split(",") | index("images") != null) and
    .avail >= (($gib + $reserve) * 1073741824)'
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  'pvesh get /cluster/resources --type vm --output-format json' |
  jq -e --argjson vmid "$REQUESTED_VMID" 'all(.[]; .vmid != $vmid)'
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" 'ip -j -4 address' |
  jq -e --arg ip "${IP_CIDR%/*}" 'all(.[].addr_info[]; .local != $ip)'
printf -v CHECK_ARGS '%q ' "$PVE_NODE" "$STORAGE" "$BRIDGE" "$IP_CIDR" "$DNS"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $CHECK_ARGS" <<'PVE'
set -euo pipefail
test "$(hostname -s)" = "$1"
STORAGE=$2
BRIDGE=$3
IP_CIDR=$4
DNS=$5
free -h
pvesm status --storage "$STORAGE"
ip -d link show dev "$BRIDGE"
test -d "/sys/class/net/$BRIDGE/bridge"
test "$(cat "/sys/class/net/$BRIDGE/carrier")" = 1
bridge link show master "$BRIDGE"
ip -br address
ip -4 route
ip -6 route
test "$(sysctl -n net.ipv4.ip_forward)" = 1
ip -4 route get "${IP_CIDR%/*}"
ip -4 route get "$DNS"
ip -4 route get 1.1.1.1
ip -4 neigh show dev "$BRIDGE"
for config in /etc/pve/qemu-server/*.conf /etc/pve/lxc/*.conf; do
  test -f "$config" || continue
  printf '\n%s\n' "$config"
  cat "$config"
done
cat /etc/network/interfaces
find /etc/network/interfaces.d -maxdepth 1 -type f -exec cat {} \;
nft list ruleset
iptables-save
ip6tables-save
find /etc/pve/firewall -maxdepth 1 -type f -exec sh -c 'echo "$1"; cat "$1"' sh {} \;
PVE
HOST=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR | split("/") | .[0]' "$VALUES")
case "$(uname -s)" in
  Darwin) route -n get "$HOST" ;;
  Linux) ip -4 route get "$HOST" ;;
  *) echo "Inspect the native workstation route before continuing" >&2; exit 1 ;;
esac
```

Require the intended bridge, guest route via it, upstream/default route and DNS route, sufficient physical RAM and real storage headroom. Thin provisioning is not available physical capacity. Review every bridge attachment and native guest configuration for address use, including manually configured guests whose address is not in Cloud-Init. An isolated bridge with no ports/guests plus no host address in use establishes an empty segment; a routed upstream does not allocate addresses there. Otherwise consult the address authority for that segment (DHCP/static inventory or its owner). A failed ping or empty neighbor cache alone never proves that an address is free.

Inspect the effective rules, not merely a firewall service's status. An unrestricted host forwarding policy does not prove LAN-only service admission. Establish that outcome through existing upstream enforcement or an agreed guest-local implementation before K3s/service exposure. Globally routed guest IPv6 needs equivalent admission rules or no new inbound IPv6. Guest-only rules cannot distinguish a WAN request whose upstream NAT rewrites its source into an admitted LAN address; record that boundary and resolve such forwarding if present. Router administration is required only for an actual unresolved router-owned dependency, not as a universal preflight gate. Do not silently add NAT or modify host/router rules.

## Download and verify the guest image

Retain the dated image on Proxmox in a cache distinct from VM disks. An interrupted download does not become an importable image:

```bash
IMAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.image' "$VALUES")
IMAGE_SHA512=$(yq -er '.vms[strenv(VM_ID)].configuration.imageSHA512' "$VALUES")
printf -v IMAGE_ARGS '%q ' "$IMAGE" "$IMAGE_SHA512" "$DISK"
IMAGE_INFO=$(ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $IMAGE_ARGS" <<'PVE'
set -euo pipefail
IMAGE=$1
IMAGE_SHA512=$2
DISK=$3
CACHE=/var/lib/vz/template/iso/bartl-base
install -d -m 0700 "$CACHE"
IMAGE_FILE="$CACHE/${IMAGE##*/}"
if test ! -f "$IMAGE_FILE"; then
  curl --fail --location --proto '=https' --tlsv1.2 "$IMAGE" -o "$IMAGE_FILE.part"
  printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE.part" | sha512sum -c - >&2
  mv "$IMAGE_FILE.part" "$IMAGE_FILE"
fi
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" | sha512sum -c - >&2
qemu-img info --output=json "$IMAGE_FILE"
PVE
)
jq -e --argjson gib "$DISK" '.format == "qcow2" and
  (."virtual-size" <= ($gib * 1073741824)) and
  (."backing-filename" == null)' <<< "$IMAGE_INFO"
```

Do not import an image with an unexpected checksum, format or backing-file dependency. Cache availability does not qualify the guest or cluster.

## Create and record the VM

Create the empty VM without starting it. Recheck the VMID immediately before creation, then record the native UUID immediately:

```bash
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  'pvesh get /cluster/resources --type vm --output-format json' |
  jq -e --argjson vmid "$REQUESTED_VMID" 'all(.[]; .vmid != $vmid)'
printf -v CREATE_ARGS '%q ' "$PVE_RUN" "$PVE_NODE" "$REQUESTED_VMID" "$VM_NAME" "$CORES" "$MEMORY" "$BRIDGE"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $CREATE_ARGS" <<'PVE'
set -euo pipefail
PVE_RUN=$1
NODE=$2
test "$(hostname -s)" = "$NODE"
VMID=$3
VM_NAME=$4
CORES=$5
MEMORY=$6
BRIDGE=$7
# qm create itself also refuses an occupied VMID.
qm create "$VMID" --name "$VM_NAME" --ostype l26 --cpu host --cores "$CORES" \
  --memory "$MEMORY" --balloon 0 --net0 "virtio,bridge=$BRIDGE" \
  --scsihw virtio-scsi-pci --serial0 socket --vga serial0 --onboot 0
pvesh get "/nodes/$NODE/qemu/$VMID/config" --output-format json > "$PVE_RUN/created.json"
PVE
```

Retain the returned identity before importing disks or starting the VM:

```bash
CREATED=$(ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "cat '$PVE_RUN/created.json'")
export OBSERVED
OBSERVED=$(jq -ce --argjson vmid "$REQUESTED_VMID" '{vmid: $vmid, name: .name,
  smbiosUUID: (.smbios1 | capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid)}' <<< "$CREATED")
yq -i '.vms[strenv(VM_ID)].observed = (strenv(OBSERVED) | from_json)' "$VALUES"
git -C "$BASE_REPO" rev-parse HEAD > "$CLUSTER_WORK_DIR/source-revision"
```

If creation or recording is interrupted, inspect the native VM and the retained result before continuing. Never create a second VM to hide an uncertain first result. The selected VMID is not sufficient proof that a later VM occupying that ID is ours; retain and compare its UUID.

After recording the created identity, reload the required inputs in a separate SSH operation and verify the live UUID and cached image before disk import/first boot:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
[[ "$EXPECTED_UUID" =~ ^[0-9A-Fa-f-]+$ ]]
printf -v IMPORT_ARGS '%q ' "$PVE_RUN" "$PVE_NODE" "$REQUESTED_VMID" "$EXPECTED_UUID" "$DISK" "$STORAGE" "$IP_CIDR" "$GATEWAY" "$DNS" "$IMAGE" "$IMAGE_SHA512"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/qemu/$REQUESTED_VMID/config --output-format json" |
  jq -e --arg uuid "$EXPECTED_UUID" '.smbios1 |
    capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid'
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $IMPORT_ARGS" <<'PVE'
set -euo pipefail
PVE_RUN=$1
NODE=$2
test "$(hostname -s)" = "$NODE"
VMID=$3
EXPECTED_UUID=$4
DISK=$5
STORAGE=$6
IP_CIDR=$7
GATEWAY=$8
DNS=$9
IMAGE=${10}
IMAGE_SHA512=${11}
IMAGE_FILE="/var/lib/vz/template/iso/bartl-base/${IMAGE##*/}"
# No concurrent provider edits between the UUID check and this operation.
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" | sha512sum -c -
qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$IMAGE_FILE,discard=on"
qm disk resize "$VMID" scsi0 "${DISK}G"
qm set "$VMID" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
  --ciuser debian --sshkeys "$PVE_RUN/administrator.pub" \
  --ipconfig0 "ip=$IP_CIDR,gw=$GATEWAY" --nameserver "$DNS"
qm cloudinit dump "$VMID" network
qm config "$VMID"
qm start "$VMID"
PVE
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
    UserKnownHostsFile "$CLUSTER_WORK_DIR/known_hosts-$UUID"
    HostKeyAlgorithms ssh-ed25519
    StrictHostKeyChecking yes
EOF
```

Confirm VMID, UUID, configured address and MAC through native Proxmox state before first trust. The console may additionally show the guest's SSH fingerprint. `accept-new` is explicit first-use trust after that review, not cryptographic console verification; a route/ping alone is not identity. Retain the identity-bound trust file; later changed keys must fail:

```bash
printf -v NODE_Q '%q' "$PVE_NODE"
LIVE=$(ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/qemu/$REQUESTED_VMID/config --output-format json")
jq -e --arg uuid "$UUID" '.smbios1 |
  capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid' <<< "$LIVE"
jq '{name, smbios1, net0, ipconfig0}' <<< "$LIVE"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "ip -4 neigh show to '$HOST'; qm cloudinit dump '$REQUESTED_VMID' network"
# Review that native result against the retained address/identity before first use.
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 \
  "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

If `cloud-init status --wait` returns 2, inspect its degraded completion before continuing:

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  'cloud-init status --long; sudo -n tail -n 60 /var/log/cloud-init-output.log'
```

An empty `errors` list with only the Proxmox-generated deprecated string `user` warning is not a failed guest installation; continue with the checks below on the same VM/disks. Other errors or incomplete modules require diagnosis at their owner before proceeding. Never reinitialize Cloud-Init or replace the VM merely to clear a warning.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" bash -se <<'GUEST'
set -euo pipefail
. /etc/os-release
test "$ID" = debian && test "$VERSION_ID" = 13
test "$(uname -m)" = x86_64
sudo -n true
ip -br -4 address
ip -4 route
ip -6 address
ip -4 route get 192.168.178.1
ip -4 route get 1.1.1.1
cat /etc/resolv.conf
resolvectl status
getent ahostsv4 deb.debian.org
curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io
df -h /
free -h
GUEST
```

Require the selected guest IPv4, expected default route and DNS, successful verified HTTPS egress, sudo access, and sufficient guest disk/RAM. Inspect failure at the owning router/host/guest boundary; do not replace the routed LAN with NAT or open public ports merely to pass this check. Local access to the hypervisor is not this guest test.

### Enforce the selected LAN-only guest policy

Use this only for the selected routed IPv4 LAN-only profile when existing enforcement is insufficient. `configuration.allowedIPv4CIDRs` in the validated installation record owns the approved administration and service-client sources; absence stops this block, not a fallback to broad admission. The example selections are the existing LAN and guest subnet, not arbitrary defaults for another installation. This adds only a guest-owned nftables table. Filtering on the actual uplink in prerouting after conntrack but before DNAT also covers ServiceLB/NodePort traffic which can bypass INPUT. Pod interfaces, forwarding, output and K3s-owned rules remain untouched. Unsolicited IPv6 is denied; this profile does not publish IPv6 services. Established/related replies preserve guest DNS/HTTPS egress.

```bash
ALLOWED_IPV4_CIDRS=$(yq -o=json '.vms[strenv(VM_ID)].configuration.allowedIPv4CIDRs' "$VALUES" |
  jq -er 'select(type == "array" and length > 0) | join(",")')
[[ "$ALLOWED_IPV4_CIDRS" =~ ^[0-9./,]+$ ]]
printf -v POLICY_ARGS '%q ' "$ALLOWED_IPV4_CIDRS"
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  "sudo -n bash -se -- $POLICY_ARGS" <<'GUEST'
set -euo pipefail
ALLOWED_IPV4_CIDRS=$1
apt-get update
apt-get install -y --no-install-recommends nftables jq
test "$(systemctl is-enabled nftables.service)" = disabled
test "$(systemctl is-active nftables.service)" = inactive
UPLINK=$(ip -j -4 route get 1.1.1.1 | jq -er '.[0].dev')
[[ "$UPLINK" =~ ^[a-zA-Z0-9_.:-]+$ ]]
test ! -e /etc/bartl-base-lan.nft
test ! -e /etc/systemd/system/bartl-base-lan.service
cat > /etc/bartl-base-lan.nft <<EOF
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
nft --check --file /etc/bartl-base-lan.nft
cat > /etc/systemd/system/bartl-base-lan.service <<'UNIT'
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
systemctl daemon-reload
systemctl enable --now bartl-base-lan.service
systemctl is-active bartl-base-lan.service
nft list table inet bartl_base
GUEST
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  'sudo -n nft list table inet bartl_base; curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io'
```

Require the distribution `nftables.service` to remain disabled/inactive; if it is enabled or active, inspect its rule ownership before proceeding, not a global flush or blind disable. The own-table service loads before K3s/network startup and atomically replaces only its table on reload. For unchanged retained configuration, validate with `sudo nft --check --file /etc/bartl-base-lan.nft`, then reload using `sudo systemctl reload bartl-base-lan`; reconnect and repeat allowed/denied checks. Reload resets the counter. Admission/uplink changes require an explicit access decision and an update to the authoritative installation configuration, followed by regeneration of the effective guest file; do not make that file a competing desired inventory. Stopping the oneshot service does not delete its rules. Removing this boundary requires a separate access decision. Recheck both services and the table after guest reboot.

Keep automatic startup disabled while preparing or diagnosing the guest. After guest access, egress and the selected guest policy above succeed, enable it for the prepared VM from the workstation, checking the retained native identity first. K3s and its qualification follow afterward:

```bash
set -euo pipefail
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].observed.vmid' "$VALUES")
[[ "$REQUESTED_VMID" =~ ^[0-9]+$ ]]
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
printf -v NODE_Q '%q' "$PVE_NODE"
LIVE=$(ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/qemu/$REQUESTED_VMID/config --output-format json")
jq -e --arg uuid "$EXPECTED_UUID" '.smbios1 |
  capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid' <<< "$LIVE"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm set '$REQUESTED_VMID' --onboot 1"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/qemu/$REQUESTED_VMID/config --output-format json" |
  jq -e --arg uuid "$EXPECTED_UUID" '.onboot == 1 and
    (.smbios1 | capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid)'
```

After the actual guest address agrees with the selected address, record that observation and the API endpoint which the next procedure will establish:

```bash
export HOST
yq -i '.vms[strenv(VM_ID)].observed.ipv4 = strenv(HOST) |
  .clusters[strenv(CLUSTER_ID)].observed.api.endpoint = ("https://" + strenv(HOST) + ":6443")' "$VALUES"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
```

Follow [Install K3s](k3s.md#install-k3s). This cluster scope clears Proxmox fields. The common procedure consumes the retained API address, guest SSH binding and declared environment, not hypervisor access or credentials. An endpoint recorded before bootstrap is a target binding, not a claim that the API is already running.

## Additional LAN-only qualification

After K3s bootstrap, select and [publish the temporary endpoint](qualification-dns.md) with a unique `DNS_SUBNAME`, then run the [common qualification](qualification.md). At its provider-exposure handoff, before fixture removal, return here with the synthetic echo ingress still present. Require successful workstation API access and actual echo HTTP through the agreed LAN route, preserved client source and the own-table policy still in place after reboot.

This optional qualification probe requires the prepared guest policy, existing Perl on the selected Proxmox host and authorization for one diagnostic raw packet. It makes no host/router configuration change. It sends exactly one TCP SYN from reserved synthetic `198.51.100.1:49191` to the guest's ingress port 80. The guest counter must increase by exactly one. This proves synthetic denied-source enforcement through the actual uplink, not independent Internet-origin reachability or the router's WAN/SNAT configuration. Run with unrelated traffic excluded; repeat only after explaining any counter discrepancy.

```bash
cd "$CLUSTER_WORK_DIR"
eval "$(direnv export bash)"
HOST=$(yq -er '.vms[strenv(VM_ID)].observed.ipv4' "$VALUES")
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" bash -se <<'GUEST'
set -euo pipefail
test "$(systemctl is-enabled nftables.service)" = disabled
test "$(systemctl is-active nftables.service)" = inactive
systemctl is-enabled bartl-base-lan.service
systemctl is-active bartl-base-lan.service
sudo -n nft list table inet bartl_base
ip -6 address
ip -6 route
GUEST
BEFORE=$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  'sudo -n nft -j list counter inet bartl_base denied_uplink' |
  jq -er '[.nftables[] | .counter? // empty | .packets] | select(length == 1) | .[0]')
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" perl - "$HOST" <<'PERL'
use strict;
use warnings;
use Socket qw(AF_INET SOCK_RAW IPPROTO_RAW IP_HDRINCL IPPROTO_IP inet_aton sockaddr_in);
my $dst = inet_aton($ARGV[0]) or die "Invalid guest IPv4";
my $src = inet_aton("198.51.100.1");
sub checksum {
  my ($bytes) = @_;
  $bytes .= "\0" if length($bytes) % 2;
  my $sum = 0;
  $sum += $_ for unpack("n*", $bytes);
  $sum = ($sum & 65535) + ($sum >> 16) while $sum >> 16;
  return (~$sum) & 65535;
}
my $tcp = pack("nnNNCCnnn", 49191, 80, 1, 0, 0x50, 0x02, 1024, 0, 0);
substr($tcp, 16, 2) = pack("n", checksum($src . $dst . pack("CCn", 0, 6, 20) . $tcp));
my $ip = pack("CCnnnCCna4a4", 0x45, 0, 40, 49191, 0, 64, 6, 0, $src, $dst);
substr($ip, 10, 2) = pack("n", checksum($ip));
socket(my $sock, AF_INET, SOCK_RAW, IPPROTO_RAW) or die "socket: $!";
setsockopt($sock, IPPROTO_IP, IP_HDRINCL, pack("i", 1)) or die "IP_HDRINCL: $!";
send($sock, $ip . $tcp, 0, sockaddr_in(80, $dst)) == 40 or die "send: $!";
print "Sent one SYN 198.51.100.1:49191 -> $ARGV[0]:80\n";
PERL
AFTER=$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  'sudo -n nft -j list counter inet bartl_base denied_uplink' |
  jq -er '[.nftables[] | .counter? // empty | .packets] | select(length == 1) | .[0]')
printf 'Denied uplink packets: %s -> %s\n' "$BEFORE" "$AFTER"
test "$AFTER" -eq "$((BEFORE + 1))"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
```

The IPv4 LAN-only rules admit no new IPv6 traffic on the uplink, including to DNAT services; inspect the live addresses/routes and table rather than inferring IPv6 isolation from an absent IPv4 listener. There is no claim of an independently exercised WAN path. The probe creates no persistent fixture. Return to common qualification for namespace/PVC cleanup, then [remove the temporary endpoint](qualification-dns.md#remove-the-temporary-endpoint-before-releasing-the-address) and verify both authoritative servers. Retain the Proxmox VM/disks and K3s.

## Resume and inspect the machine

Ordinary Kubernetes/application work uses [Work with an existing cluster](../README.md#work-with-an-existing-cluster), without Proxmox credentials. To inspect the provider-owned machine, enter its `base/` directory and continue at the next prompt so `load_proxmox` selects the retained provider and observed VMID. Do not resolve a new image or replay creation.

```bash
cd "$CLUSTER_WORK_DIR"
```

At the next prompt:

```bash
set -euo pipefail
[[ "$VMID" =~ ^[0-9]+$ ]]
printf -v NODE_Q '%q' "$PVE_NODE"
LIVE=$(ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" \
  "pvesh get /nodes/$NODE_Q/qemu/$VMID/config --output-format json")
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
jq -e --arg uuid "$EXPECTED_UUID" '.smbios1 |
  capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid' <<< "$LIVE"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm status '$VMID'; qm config '$VMID'"
```

An absent VM or UUID mismatch stops management. Reconcile ownership with the provider before changing records. Host, bridge, storage pools and other guests remain outside this VM's disposal authority.

## Remove the selected cluster

This deletes the selected managed VM and its attached VM-owned disks, including node-local application state. First retire or remove its applications, settle backups and retained inputs, close/remove its service access and DNS, and approve this exact loss. Do not stop or delete the Proxmox host, its shared bridge, pool or unrelated guests.

Enter provider scope and run the live UUID check in **Resume and inspect the machine**. Inspect the selected record, dependent deployments and native disks/snapshots:

```bash
set -euo pipefail
yq -e '.clusters[strenv(CLUSTER_ID)].ownership == "managed" and
  .vms[strenv(VM_ID)].ownership == "managed"' "$VALUES" >/dev/null
yq '{"cluster": .clusters[strenv(CLUSTER_ID)], "vm": .vms[strenv(VM_ID)],
  "deployments": (.deployments // {} | with_entries(select(.value.cluster == strenv(CLUSTER_ID))))}' "$VALUES"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm config '$VMID'; qm listsnapshot '$VMID'"
```

Confirm every attached disk belongs to this VM and may be destroyed. Native `qm destroy` removes attached disks; do not attach shared/external volumes to this profile and then assume the ownership field protects them. For interrupted preparation, inventory unused/imported volumes separately and authorize their disposal explicitly; do not use a blanket purge of matching volume names.

After approval, with concurrent changes excluded:

```bash
set -euo pipefail
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm shutdown '$VMID' --timeout 120"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm status '$VMID'" | grep -Fx 'status: stopped'
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "qm destroy '$VMID'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm --output-format json' |
  jq -e --argjson vmid "$VMID" 'all(.[]; .vmid != $vmid)'
```

If graceful shutdown fails, investigate; this command sequence does not authorize forced power-off. A failed provider query is not absence. Verify the previously inspected VM-owned volumes are absent through `pvesm list <storage>` before deleting their record; snapshots and external backups have their own disposition.

Only after confirmed disposal:

```bash
yq -i '
  [(.deployments // {} | to_entries | .[] | select(.value.cluster == strenv(CLUSTER_ID)) | .key)] as $retired |
  del(.operations.deployments[] | select(key as $id | $retired | contains([$id]))) |
  del(.operations.recovery.points[][] | select(.deployment as $id | $retired | contains([$id]))) |
  del(.deployments[] | select(.cluster == strenv(CLUSTER_ID))) |
  del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])' "$VALUES"
cd "$WORK_DIR"
```

Keep the provider binding, shared networks, backup repositories and other installation entries. Protected local-file disposal remains a separate retention decision.

## Native references

- [Proxmox Cloud-Init support](https://pve.proxmox.com/wiki/Cloud-Init_Support)
- [Proxmox qm manual](https://pve.proxmox.com/pve-docs/qm.1.html)
- [Debian official cloud images](https://cloud.debian.org/images/cloud/trixie/)
