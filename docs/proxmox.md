# Provide a Debian VM with Proxmox VE

This path creates one Debian 13 amd64 VM on an existing Proxmox VE 9 node, then hands it to the [shared K3s procedure](k3s.md#install-k3s). It does not install or reconfigure the hypervisor, its bridge, router, DNS or storage pool. A second Proxmox node does not imply a shared Kubernetes cluster.

## Prerequisites

Start with [Get the Base recipe](../README.md#get-the-base-recipe) and select the installation through the README. Use workstation Bash with direnv hooked into the shell, jq, Mike Farah yq, Node.js and OpenSSH. All blocks below run on the workstation; remote work is an explicit SSH command or heredoc. Keep `BASE_REPO`, `WORK_DIR` and `VALUES` from that preparation. After changing context directories, continue at the next prompt so direnv loads the selected context.

Use an existing Proxmox VE 9 host with working package repositories, VM/Cloud-Init storage, a bridge and sufficient capacity. Retain its root SSH configuration with the authorized identity, known host key and `StrictHostKeyChecking yes`. The connection check below disables sharing so it tests independent access.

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
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" 'id -u; hostname -s; pveversion'
yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "proxmox", "scope": {"node": strenv(PVE_NODE), "sshHost": strenv(PVE_SSH_HOST)},
  "credentials": {"file": strenv(PVE_SSH_CONFIG)}
}' "$VALUES"
```

Require UID 0, the selected node name and the supported Proxmox version. A successful shared-socket login is not independent key access. No private key is copied to Proxmox. Preserve the SSH configuration, its authorized identity and trust independently of the VM and its future applications.

## Select the image and define the VM

Choose unused installation-local VM/cluster identifiers, an existing provider entry and the machine/network inputs. The examples describe a routed LAN; size RAM/disk for the workload and capture/restore headroom.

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

Compare the displayed fingerprint with the approved administrator identity. For an agent-only identity, save just its approved public key from `ssh-add -L` instead of running `ssh-keygen -y`. Do not copy every agent key into the guest.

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
```

Validate the record with the matching [installation schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record) before provisioning. Older schema revisions without Proxmox support are not compatible merely because they also say version 1.

## Prepare the host operation

Read the selected settings on the workstation. Only the chosen public key is staged in a private VM-specific directory on Proxmox; no host JSON parser or extra host package is required. The same setup block can be used after a host restart for a retained VM, but creation below must never be replayed over one.

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].configuration.vmid' "$VALUES")
export PVE_RUN="/run/bartl-base-$REQUESTED_VMID"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "install -d -m 0700 '$PVE_RUN'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/administrator.pub'" < "$SSH_PUBLIC_KEY_FILE"
```

Inspect capacity, address ownership and routing with native tools. Allow physical headroom for the host, concurrent workloads and capture/restore, beyond the requested VM RAM/disk:

```bash
VM_NAME=$(yq -er '.vms[strenv(VM_ID)].configuration.name' "$VALUES")
CORES=$(yq -er '.vms[strenv(VM_ID)].configuration.cores' "$VALUES")
MEMORY=$(yq -er '.vms[strenv(VM_ID)].configuration.memoryMiB' "$VALUES")
DISK=$(yq -er '.vms[strenv(VM_ID)].configuration.diskGiB' "$VALUES")
STORAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.storage' "$VALUES")
BRIDGE=$(yq -er '.vms[strenv(VM_ID)].configuration.bridge' "$VALUES")
IP_CIDR=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR' "$VALUES")
GATEWAY=$(yq -er '.vms[strenv(VM_ID)].configuration.gatewayIPv4' "$VALUES")
DNS=$(yq -er '.vms[strenv(VM_ID)].configuration.dnsServer' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "pvesh get /nodes/$PVE_NODE/status; pvesm status --storage '$STORAGE'; pvesh get /cluster/resources --type vm"
printf -v CHECK_ARGS '%q ' "$BRIDGE" "$IP_CIDR" "$DNS"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -s -- $CHECK_ARGS" <<'PVE'
BRIDGE=$1
IP_CIDR=$2
DNS=$3
free -h
ip -d link show dev "$BRIDGE"
cat "/sys/class/net/$BRIDGE/carrier"
bridge link show master "$BRIDGE"
ip -br address
ip -4 route
ip -6 route
sysctl net.ipv4.ip_forward
ip -4 route get "${IP_CIDR%/*}"
ip -4 route get "$DNS"
ip -4 route get 1.1.1.1
ip -4 neigh show dev "$BRIDGE"
grep -HE '^(name|hostname|net[0-9]+|ipconfig[0-9]+):' /etc/pve/qemu-server/*.conf /etc/pve/lxc/*.conf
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

Check physical RAM/storage headroom, the bridge, routes and forwarding (`net.ipv4.ip_forward = 1`). Thin provisioning is not physical capacity. Check the guest address against the segment's static/DHCP inventory. For an empty isolated bridge, inspect its ports, guest configurations and host addresses; a failed ping alone does not establish that an address is free.

Inspect the effective firewall rules before exposing K3s. Apply the agreed guest-local policy if needed. Guest source filtering cannot distinguish an upstream request whose source has been rewritten into an admitted LAN address.

## Download and verify the guest image

Retain the dated image on Proxmox in a cache distinct from VM disks. An interrupted download does not become an importable image:

```bash
IMAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.image' "$VALUES")
IMAGE_SHA512=$(yq -er '.vms[strenv(VM_ID)].configuration.imageSHA512' "$VALUES")
printf -v IMAGE_ARGS '%q ' "$IMAGE" "$IMAGE_SHA512"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $IMAGE_ARGS" <<'PVE'
set -euo pipefail
IMAGE=$1
IMAGE_SHA512=$2
CACHE=/var/lib/vz/template/iso/bartl-base
install -d -m 0700 "$CACHE"
IMAGE_FILE="$CACHE/${IMAGE##*/}"
if test ! -f "$IMAGE_FILE"; then
  curl --fail --location --proto '=https' --tlsv1.2 "$IMAGE" -o "$IMAGE_FILE.part"
  printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE.part" | sha512sum -c - >&2
  mv "$IMAGE_FILE.part" "$IMAGE_FILE"
fi
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" | sha512sum -c - >&2
qemu-img info "$IMAGE_FILE"
PVE
```

Check that `qemu-img info` reports qcow2, no backing file and a virtual size no larger than the selected VM disk. Do not import an image with an unexpected checksum, format or backing-file dependency.

## Create and record the VM

Create the empty VM without starting it. Confirm the selected VMID is free in the native resource list; `qm create` also refuses an occupied ID:

```bash
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
printf -v CREATE_ARGS '%q ' "$PVE_RUN" "$PVE_NODE" "$REQUESTED_VMID" "$VM_NAME" "$CORES" "$MEMORY" "$BRIDGE"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $CREATE_ARGS" <<'PVE'
set -euo pipefail
PVE_RUN=$1
NODE=$2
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
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

Compare the native UUID with the retained UUID; stop on mismatch or a failed query. With concurrent provider edits excluded, import and configure the disk:

```bash
printf -v IMPORT_ARGS '%q ' "$PVE_RUN" "$REQUESTED_VMID" "$DISK" "$STORAGE" "$IP_CIDR" "$GATEWAY" "$DNS" "$IMAGE" "$IMAGE_SHA512"
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" "bash -se -- $IMPORT_ARGS" <<'PVE'
set -euo pipefail
PVE_RUN=$1
VMID=$2
DISK=$3
STORAGE=$4
IP_CIDR=$5
GATEWAY=$6
DNS=$7
IMAGE=$8
IMAGE_SHA512=$9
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
ssh -F "$PVE_SSH_CONFIG" -S none -o BatchMode=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'; ip -4 neigh show to '$HOST'; qm cloudinit dump '$REQUESTED_VMID' network"
printf 'Retained UUID: %s; address: %s\n' "$UUID" "$HOST"
```

Compare UUID, address and MAC with the retained record. Stop on any mismatch. After that review, establish first-use trust:

```bash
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
printf -v GUEST_CHECK_ARGS '%q ' "$DNS"
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" "bash -s -- $GUEST_CHECK_ARGS" <<'GUEST'
. /etc/os-release
test "$ID" = debian && test "$VERSION_ID" = 13
test "$(uname -m)" = x86_64
sudo -n true
ip -br -4 address
ip -4 route
ip -6 address
ip -4 route get "$1"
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
  'systemctl is-enabled nftables.service; systemctl is-active nftables.service; systemctl is-enabled bartl-base-lan.service; systemctl is-active bartl-base-lan.service; sudo -n nft list table inet bartl_base; ip -6 address; ip -6 route'
```

For the guest-owned policy, require `nftables.service` disabled/inactive and `bartl-base-lan.service` enabled/active, with the selected uplink/CIDRs in the live table. Repeat after a planned guest reboot; do not reboot as part of routine inspection. The `denied_uplink` counter includes all dropped uplink traffic, not just a particular test. These rules deny new IPv6 uplink traffic, including DNAT services, but cannot distinguish WAN traffic whose source an upstream NAT rewrites to an admitted LAN address.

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
