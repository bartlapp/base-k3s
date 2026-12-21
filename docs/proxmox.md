# Provide a Debian VM with Proxmox VE

Provision one Debian 13 amd64 VM on an existing Proxmox VE 9 node, then hand it to K3s. This recipe does not install or reconfigure the hypervisor, bridge, router, DNS or storage pool.

For an existing VM, [inspect it by its retained identity](#resume-and-inspect-the-machine), [maintain guest admission](#check-and-maintain-guest-admission), or [remove the selected cluster](#remove-the-selected-cluster) without repeating creation.

## Prerequisites

Start in the [selected installation root](../README.md#select-the-installation-for-the-new-cluster) with prepared workstation Bash, its root `.envrc` loaded, and Node.js for image metadata. The commands run on the workstation; remote actions use explicit SSH. After each context change, wait for the next prompt.

On the existing host, require authorized root SSH access, working package repositories, a bridge, VM and Cloud-Init storage and enough capacity. Match the endpoint before first contact. The [installation SSH trust policy](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#native-installation-ssh) uses trust on first use (TOFU) and retains the host key in `$WORK_DIR/known_hosts`. Independent login checks bypass existing SSH sockets.

Prepare routed IPv4 access, forwarding and the authorized administration/client networks. Guest and site networks cannot overlap the [K3s Pod and Service ranges](k3s.md#check-the-provider-handoff). The guest needs DNS and HTTPS egress. Inspect effective admission before creating the VM; if upstream rules do not enforce it, apply the [guest-local policy](#enforce-the-selected-lan-only-guest-policy) before K3s.

## Register the Proxmox node

Inspect `.providers` in `installation.yaml`. If the intended node is recorded, keep that entry and skip registration. For a new binding, select the actual node name, host/alias and existing absolute SSH configuration path. Before writing the provider record, check independent root access:

```bash
export PROVIDER_ENTRY=proxmox
export PVE_NODE=pve1
export PVE_SSH_HOST=root@pve.example.net
export PVE_SSH_CONFIG="$HOME/.ssh/proxmox-admin.config"

test -r "$PVE_SSH_CONFIG"
ssh -F "$PVE_SSH_CONFIG" -S none -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" "$PVE_SSH_HOST" true
ssh -F "$PVE_SSH_CONFIG" -S none -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" 'id -u; hostname -s; pveversion'
```

Require UID `0`, the selected hostname and Proxmox VE 9. Only then record the binding:

```bash
yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "proxmox", "scope": {"node": strenv(PVE_NODE), "sshHost": strenv(PVE_SSH_HOST)},
  "credentials": {"file": strenv(PVE_SSH_CONFIG)}
}' "$VALUES"
```

Every host command supplies the installation trust file explicitly, including with an independent SSH config. Preserve authorized host authentication outside the VM and its future applications; no private key is copied.

### Retain provider SSH inputs

To derive the provider's SSH config from inventory, record the verified endpoint with an unused name and alias. Skip this section if it is already recorded or if you are retaining a supplied absolute SSH config and its independent authentication. For deliberate private-key selection in a generated config, set `PVE_PRIVATE_KEY_FILE` to the approved existing absolute path.

```bash
set -euo pipefail
export PVE_ENDPOINT=proxmox-administration
PVE_SSH_HOST=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].scope.sshHost' "$VALUES")
PVE_SSH_CONFIG=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].credentials.file' "$VALUES")
if [[ "$PVE_SSH_CONFIG" != /* ]]; then PVE_SSH_CONFIG="$WORK_DIR/$PVE_SSH_CONFIG"; fi
PVE_EFFECTIVE=$(ssh -G -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST")
export PVE_HOST PVE_USER PVE_PORT
PVE_HOST=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "hostname" {print $2}')
PVE_USER=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "user" {print $2}')
PVE_PORT=$(printf '%s\n' "$PVE_EFFECTIVE" | awk '$1 == "port" {print $2}')
if [ -n "${PVE_PRIVATE_KEY_FILE:-}" ]; then
  [[ "$PVE_PRIVATE_KEY_FILE" == /* ]] && test -f "$PVE_PRIVATE_KEY_FILE"
  export PVE_PRIVATE_KEY_FILE
fi
yq -e '.sshAccess.endpoints[strenv(PVE_ENDPOINT)] == null' "$VALUES" >/dev/null
yq -i '
  .sshAccess.endpoints[strenv(PVE_ENDPOINT)] = {
    "owner":{"kind":"provider","id":strenv(PROVIDER_ENTRY)},
    "aliases":[strenv(PVE_ENDPOINT)],"host":strenv(PVE_HOST),"user":strenv(PVE_USER),
    "port":env(PVE_PORT)} |
  .providers[strenv(PROVIDER_ENTRY)].scope.sshHost = strenv(PVE_ENDPOINT) |
  .providers[strenv(PROVIDER_ENTRY)].credentials.file = "ssh.config"
' "$VALUES"
if [ -n "${PVE_PRIVATE_KEY_FILE:-}" ]; then
  yq -i '.sshAccess.endpoints[strenv(PVE_ENDPOINT)].privateKeyFile = strenv(PVE_PRIVATE_KEY_FILE)' "$VALUES"
fi
direnv reload
```

At the next prompt, read the alias with `PVE_SSH_HOST=$(yq -er '.providers[strenv(PROVIDER_ENTRY)].scope.sshHost' "$VALUES")`, then verify `ssh -F "$WORK_DIR/ssh.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" 'id -u; hostname -s'`. Require root on the intended node. Stop on missing trust, key changes or a conflicting binding; do not overwrite another endpoint or copy private keys into the installation.

## Select the image and define the VM

Choose unused cluster and VM IDs and directories, following the [new-VM naming convention](../README.md#choose-the-provider). Set `CLUSTER_PROVIDER` to the recorded provider entry. Select the VM and routed-LAN inputs below; size RAM and disk for the workload, capture and reconstruction.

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
export SSH_PUBLIC_KEY_FILE="$HOME/.ssh/installation-admin.pub"
ssh-keygen -lf "$SSH_PUBLIC_KEY_FILE"
```

Compare the public-key fingerprint with the approved guest administrator's identity. Use only that public key; the guest SSH client uses the prepared workstation identity. For independent guest access only, set `SSH_PRIVATE_KEY_FILE` to the approved existing absolute path.

Resolve the official Debian genericcloud amd64 image once. Retain the dated URL and upstream SHA-512 from verified official HTTPS; this is not detached-signature verification. Resume with that selection, not `latest`.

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

Validate the record with the matching [installation schema and validator](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-changes-to-installationyaml) before provisioning.

## Prepare the host operation

At the next prompt in `base/`, direnv selects the recorded provider SSH settings and VM. Read the selected machine settings before checking its host:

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
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "hostname -s; nproc; free -h; pvesm status --storage '$STORAGE'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Require the selected node, active storage and an unused VMID. Leave physical RAM and disk headroom for Proxmox, other guests and capture/restore. Thin provisioning does not supply physical capacity.

### Guest address

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "ip -br address; bridge link show master '$BRIDGE'; ip -4 neigh show dev '$BRIDGE'"
```

Check the chosen address against the segment's static/DHCP inventory. For an empty isolated bridge, confirm there are no attached guests or host addresses using it. If other guests are attached, inspect their network configuration through `qm config <VMID>` or `pct config <CTID>`. An empty neighbor cache or failed ping alone does not establish that the address is free.

### Routes

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "ip -4 route; sysctl net.ipv4.ip_forward; ip -4 route get '$HOST'; ip -4 route get '$DNS'; ip -4 route get 1.1.1.1"
```

The guest address must route through the selected bridge, with IPv4 forwarding enabled (`1`) and working upstream routes to DNS and the Internet.

On the workstation, inspect the route to the guest: `route -n get "$HOST"` on macOS, or `ip -4 route get "$HOST"` on Linux. It must use the intended router or hypervisor, not an unrelated VPN.

### Admission policy

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  'nft list ruleset; iptables-save; ip6tables-save'
```

Check the rules against the authorized administration and client networks, including IPv6. If needed, use the [guest-local policy](#enforce-the-selected-lan-only-guest-policy) before bootstrapping K3s. Do not change host or router rules here.

### Stage the administrator public key

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "install -d -m 0700 '$PVE_RUN'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/administrator.pub'" < "$SSH_PUBLIC_KEY_FILE"
```

`/run` is temporary. After a host restart during preparation, repeat key staging if needed, not VM creation or disk import.

## Download and verify the guest image

Download the selected dated image to a separate cache on Proxmox:

```bash
IMAGE=$(yq -er '.vms[strenv(VM_ID)].configuration.image' "$VALUES")
IMAGE_SHA512=$(yq -er '.vms[strenv(VM_ID)].configuration.imageSHA512' "$VALUES")
IMAGE_FILE="/var/lib/vz/template/iso/bartl-base/${IMAGE##*/}"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'install -d -m 0700 /var/lib/vz/template/iso/bartl-base'
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "curl --fail --location --proto '=https' --tlsv1.2 '$IMAGE' -o '$IMAGE_FILE.part'"
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE.part" |
  ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'sha512sum -c -'
```

Require checksum `OK`. Only then move the completed download into the cache:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "mv '$IMAGE_FILE.part' '$IMAGE_FILE'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qemu-img info '$IMAGE_FILE'"
```

Check that `qemu-img info` reports qcow2, no backing file and a virtual size no larger than the selected VM disk. Do not import an image with an unexpected checksum, format or backing-file dependency.

## Create and record the VM

Create the empty VM without starting it. Recheck that the selected VMID is free; `qm create` also refuses an occupied ID:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Then create it and save the native result:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "qm create '$REQUESTED_VMID' --name '$VM_NAME' --ostype l26 --cpu host --cores '$CORES' \
    --memory '$MEMORY' --balloon 0 --net0 'virtio,bridge=$BRIDGE' \
    --scsihw virtio-scsi-pci --serial0 socket --vga serial0 --onboot 0 &&
   pvesh get '/nodes/$PVE_NODE/qemu/$REQUESTED_VMID/config' --output-format json > '$PVE_RUN/created.json'"
```

Retain the returned identity before importing disks or starting the VM:

```bash
CREATED=$(ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "cat '$PVE_RUN/created.json'")
export OBSERVED
OBSERVED=$(jq -ce --argjson vmid "$REQUESTED_VMID" '{vmid: $vmid, name: .name,
  smbiosUUID: (.smbios1 | capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid)}' <<< "$CREATED")
yq -i '.vms[strenv(VM_ID)].observed = (strenv(OBSERVED) | from_json)' "$VALUES"
```

If creation or recording is interrupted, reconcile the native VM and retained result before continuing. A VMID can be reused; compare the UUID rather than creating a second VM or trusting the ID alone.

Before disk import, compare the live configuration with the retained identity:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

Compare the native UUID with the retained UUID; stop on mismatch or a failed query. With concurrent provider edits excluded, verify the cached image again and import the disk:

```bash
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" |
  ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'sha512sum -c -'
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "qm set '$REQUESTED_VMID' --scsi0 '$STORAGE:0,import-from=$IMAGE_FILE,discard=on'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm disk resize '$REQUESTED_VMID' scsi0 '${DISK}G'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" \
  "qm set '$REQUESTED_VMID' --ide2 '$STORAGE:cloudinit' --boot order=scsi0 \
    --ciuser debian --sshkeys '$PVE_RUN/administrator.pub' \
    --ipconfig0 'ip=$IP_CIDR,gw=$GATEWAY' --nameserver '$DNS'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm cloudinit dump '$REQUESTED_VMID' network; qm config '$REQUESTED_VMID'"
```

Check the disk, boot order, administrator and network settings, then start the VM:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm start '$REQUESTED_VMID'"
```

Cloud-Init uses Debian's `debian` account with passwordless sudo and no guest password. It receives only the public key. First boot needs DNS and HTTPS for its default package upgrades. After a disk or configuration failure, inspect the stopped VM before resuming the missing step; do not retry an import blindly or destroy an unrelated volume. If the guest is unreachable, use `qm terminal <VMID>` or the Proxmox console.

## Verify guest access and hand over

On the workstation, derive the address from the selected input:

```bash
export HOST SSH_USER=debian
HOST=$(yq -er '.vms[strenv(VM_ID)].configuration.ipv4CIDR | split("/") | .[0]' "$VALUES")
UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
```

Confirm VMID, UUID, configured address and MAC through native Proxmox state before first trust:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$PVE_SSH_HOST" \
  "qm config '$REQUESTED_VMID'; ip -4 neigh show to '$HOST'; qm cloudinit dump '$REQUESTED_VMID' network"
printf 'Retained UUID: %s; address: %s\n' "$UUID" "$HOST"
```

Compare the native UUID and Cloud-Init IPv4 with the record. Check the bridge neighbor entry against the VM's configured MAC; the record does not retain a MAC. Stop on mismatch. Complete [Retain guest SSH connection inputs](../README.md#retain-guest-ssh-connection-inputs), then resume here at the next prompt. First contact retains the presented host key.

```bash
ssh -F "$WORK_DIR/ssh.config" -S none -o ConnectTimeout=10 \
  "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

Status `2` means degraded completion; inspect the details before proceeding. If the nonzero status closed the creation shell, reopen prepared Bash, re-enter the selected `base/` directory, wait for direnv and run only the settings block in [Prepare the host operation](#prepare-the-host-operation) to recover `HOST` and `DNS`. Keep using the retained VM; do not rerun creation.

```bash
ssh -F "$WORK_DIR/ssh.config" -S none -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" \
  'cloud-init status --long; sudo -n tail -n 60 /var/log/cloud-init-output.log'
```

If `errors` is empty and the only warning is Proxmox's deprecated string `user` field, continue on the same VM and disks. Diagnose other errors or incomplete modules before proceeding. Do not reinitialize Cloud-Init or replace the VM to clear that warning.

### Guest identity and administrator access

```bash
ssh -F "$WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" \
  'cat /etc/os-release; uname -m; sudo -n id -u'
test "$(ssh -F "$WORK_DIR/ssh.config" -o BatchMode=yes -o StrictHostKeyChecking=yes "$CLUSTER_ID-node1" hostname -s)" = "$VM_NAME"
```

Require Debian 13, `x86_64`, UID `0` from sudo and the recorded VM name as the guest hostname. A failed check blocks K3s installation.

### Guest network and egress

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  "ip -br -4 address; ip -4 route; ip -4 route get '$DNS'; resolvectl status"
```

Compare the guest address, default gateway and DNS server with the selected values. Then check actual resolution and verified HTTPS:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'getent ahostsv4 deb.debian.org'
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io'
```

Require resolved addresses and a successful HTTPS response. Diagnose failure at the guest/router boundary; host connectivity alone does not establish guest egress.

### Guest capacity

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'df -h /; free -h'
```

Check that the root filesystem has grown to the selected disk and that RAM/disk headroom is sufficient for the workload.

### Enforce the selected LAN-only guest policy

If the approved LAN-only policy is not enforced upstream, install this guest table before K3s. It filters new uplink connections before DNAT, including ServiceLB/NodePort traffic, without changing pod interfaces or K3s rules. It denies unsolicited IPv6 and permits established replies. If the guest already has this table, [inspect or reload it](#check-and-maintain-guest-admission) instead.

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n apt-get update && sudo -n apt-get install -y --no-install-recommends nftables jq'
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl show nftables.service --property=UnitFileState,ActiveState'
```

Require `UnitFileState=disabled` and `ActiveState=inactive`. If not, inspect its rule ownership before proceeding; do not globally flush or blindly disable it.

#### Write the guest table

Read the approved CIDRs from provider context and render the table:

```bash
ALLOWED_IPV4_CIDRS=$(yq -o=json '.vms[strenv(VM_ID)].configuration.allowedIPv4CIDRs' "$VALUES" |
  jq -er 'select(type == "array" and length > 0) | join(",")')
UPLINK=$(ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  "ip -j -4 route get 1.1.1.1 | jq -er '.[0].dev'")
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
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
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft --check --file /etc/bartl-base-lan.nft'
```

#### Start the guest policy

After successful syntax validation, install and start its service:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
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
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n systemctl daemon-reload && sudo -n systemctl enable --now bartl-base-lan.service'
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl is-active bartl-base-lan.service; sudo -n nft list table inet bartl_base'
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'curl --fail --silent --show-error --head --connect-timeout 10 --max-time 30 https://get.k3s.io'
```

Require an active service, the selected uplink/CIDRs in the live table and working SSH/HTTPS egress. The table loads before network startup and K3s. It replaces only its own rules, not the global ruleset.

### Enable automatic startup and continue

Leave automatic startup off until guest access, egress and the selected admission policy pass. Compare the retained UUID first:

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].observed.vmid' "$VALUES")
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm config '$REQUESTED_VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

Compare the native UUID with the retained UUID; stop on mismatch or a failed query. With concurrent provider edits excluded:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm set '$REQUESTED_VMID' --onboot 1"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm config '$REQUESTED_VMID'"
```

Require `onboot: 1`. If the live guest IPv4 already checked above matches the configured address, record it and the API endpoint to be created by K3s:

```bash
export HOST
yq -i '.vms[strenv(VM_ID)].observed.ipv4 = strenv(HOST) |
  .clusters[strenv(CLUSTER_ID)].observed.api.endpoint = ("https://" + strenv(HOST) + ":6443")' "$VALUES"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
```

At the next prompt, follow [Install K3s](k3s.md#install-k3s) using the retained API address and guest SSH binding, without hypervisor credentials. The API becomes available after bootstrap.

## Check and maintain guest admission

After bootstrap and when service endpoints exist, check SSH/API from an approved administration source and HTTP/HTTPS from an approved client on the actual LAN route. From an available source outside the admitted CIDRs, verify that new connections are denied. If none is available, record the denial check as unexercised rather than inferring it from success on the allowed path.

If the guest table enforces admission, inspect its live state and use its counter alongside the denied-route attempt:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'systemctl show nftables.service bartl-base-lan.service --property=Id,UnitFileState,ActiveState'
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft list table inet bartl_base; ip -6 address; ip -6 route'
```

Require `nftables.service` disabled/inactive and `bartl-base-lan.service` enabled/active, with the selected uplink/CIDRs. Repeat the checks after a planned guest reboot; do not reboot for routine inspection. `denied_uplink` counts all dropped uplink traffic. The table cannot distinguish WAN traffic rewritten by upstream NAT to an admitted LAN source.

To reload unchanged configuration, run these commands through the retained guest SSH account:

```bash
ssh -F "$WORK_DIR/ssh.config" "$CLUSTER_ID-node1" \
  'sudo -n nft --check --file /etc/bartl-base-lan.nft && sudo -n systemctl reload bartl-base-lan'
```

Reload replaces only this table and resets its counter. Stopping the oneshot service does not remove its rules. For an approved CIDR change, enter provider context with `cd "$CLUSTER_WORK_DIR"` and continue at the next prompt. Update `vms.<VM_ID>.configuration.allowedIPv4CIDRs` in `installation.yaml`, repeat [Write the guest table](#write-the-guest-table), then run the reload command above and check access. Do not reinstall the service or maintain a second desired policy in the guest file.

## Resume and inspect the machine

For provider inspection, start in the recorded cluster directory. Enter its `base/` directory, which selects the retained provider and observed VMID at the next prompt. Do not resolve a new image or replay creation. Use [ordinary cluster operation](../README.md#work-with-an-existing-cluster) for Kubernetes and applications without Proxmox credentials.

```bash
cd "$CLUSTER_WORK_DIR"
```

At the next prompt:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm status '$VMID'; qm config '$VMID'"
printf 'Retained UUID: %s\n' "$EXPECTED_UUID"
```

An absent VM or UUID mismatch stops management. Reconcile ownership with the provider before changing records. Host, bridge, storage pools and other guests remain outside this VM's disposal authority.

## Remove the selected cluster

This destroys the selected VM and its attached VM-owned disks. Complete [Base's removal prerequisites](../README.md#remove-the-selected-cluster) and confirm authorization for that exact loss. Leave the host, shared bridge, storage pools and unrelated guests in place.

Run the [live UUID check in machine scope](#resume-and-inspect-the-machine). Inspect the selected record, dependent deployments and native disks/snapshots:

```bash
yq -e '.clusters[strenv(CLUSTER_ID)].ownership == "managed" and
  .vms[strenv(VM_ID)].ownership == "managed"' "$VALUES" >/dev/null
yq '{"cluster": .clusters[strenv(CLUSTER_ID)], "vm": .vms[strenv(VM_ID)],
  "deployments": (.deployments // {} | with_entries(select(.value.cluster == strenv(CLUSTER_ID))))}' "$VALUES"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm config '$VMID'; qm listsnapshot '$VMID'"
```

Confirm every attached disk belongs to this VM and may be destroyed. Native `qm destroy` removes attached disks; do not attach shared/external volumes to this profile and then assume the ownership field protects them. For interrupted preparation, inventory unused/imported volumes separately and authorize their disposal explicitly; do not use a blanket purge of matching volume names.

Prevent concurrent changes to the inventory and Proxmox resources until cleanup finishes. Stop unless this VM is the cluster's only node. If anything you plan to keep still uses credentials owned by a retiring resource, resolve that dependency first; do not silently transfer ownership.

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

After approval, with concurrent changes excluded:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm shutdown '$VMID' --timeout 120"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm status '$VMID'"
```

Require `status: stopped`; if shutdown failed, diagnose it rather than forcing power-off. After confirming the stopped VM's identity:

```bash
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" "qm destroy '$VMID'"
ssh -F "$PVE_SSH_CONFIG" -o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\"" -o StrictHostKeyChecking=accept-new "$PVE_SSH_HOST" 'pvesh get /cluster/resources --type vm'
```

Require the VM to be absent from the successfully retrieved resource list. Verify the previously inspected VM-owned volumes are absent through `pvesm list <storage>` before deleting their record; snapshots and external backups have their own disposition. A failed provider query is not absence.

Only after confirmed disposal:

```bash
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
  del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])' "$VALUES"
cd "$WORK_DIR"
```

The record update removes the selected cluster, VM and deployments, their scoped bindings and recovery-point references, preserving unrelated entries and consumers. It does not erase encrypted entries, local protected files, stored backups or their history. Those require a separate retention decision.

## Native references

- [Proxmox Cloud-Init support](https://pve.proxmox.com/wiki/Cloud-Init_Support)
- [Proxmox qm manual](https://pve.proxmox.com/pve-docs/qm.1.html)
- [Debian official cloud images](https://cloud.debian.org/images/cloud/trixie/)
