# Provide a Debian VM with Proxmox VE

This path creates one Debian 13 amd64 VM on an existing Proxmox VE 9 node, then hands it to the [shared K3s procedure](k3s.md#install-k3s). It does not install or reconfigure the hypervisor, its bridge, router, DNS or storage pool. A second Proxmox node does not imply a shared Kubernetes cluster.

## Prerequisites

Start with [Get the Base recipe](../README.md#get-the-base-recipe) and select the installation through the README. Use workstation Bash, direnv, jq, Mike Farah yq, Node.js and OpenSSH. Commands below run on the workstation unless explicitly marked as the Proxmox root shell. Keep `BASE_REPO`, `WORK_DIR` and `VALUES` from that preparation.

The selected Proxmox host must already have working package repositories, an active storage supporting VM images and Cloud-Init disks, a bridge, capacity and independently usable root SSH access. This recipe uses native `qm`/`pvesh` commands over that SSH connection, not an API token or a new management wrapper. Use a retained SSH configuration with the intended identity, verified host key and `StrictHostKeyChecking yes`; do not rely on an already authenticated ControlMaster session or change account permissions to make a preflight pass.

Choose the access policy before creation. For a routed LAN, clients and the VM need routes through the hypervisor, IP forwarding and suitable firewall rules. A host route test alone does not establish guest reachability or Internet egress. Permit SSH and the Kubernetes API only from the agreed administration sources; expose HTTP/HTTPS only to the selected service clients. Existing host/provider policy is an input, not changed by this recipe. Never turn off a firewall globally to make guest access work. VM and Kubernetes Pod/Service networks must not overlap routed LANs or VPNs. The common K3s recipe establishes its own supported network configuration; reconcile those ranges before proceeding.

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
export SSH_IDENTITY_FILE="$HOME/.ssh/installation-admin"
export SSH_PUBLIC_KEY_FILE="$SSH_IDENTITY_FILE.pub"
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
      "ipv4CIDR": strenv(VM_IPV4_CIDR), "gatewayIPv4": strenv(VM_GATEWAY), "dnsServer": strenv(VM_DNS)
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

Continue at the next prompt. Validate the record with the matching [installation schema and validator](https://github.com/bartlapp/bartl-app/blob/main/README.md#validate-an-installation-record) before provisioning. Older schema revisions without Proxmox support are not compatible merely because they also say version 1.

## Prepare the host operation

Read the chosen values from the installation. Keep the public key and generated nonsecret operation input in a private, VM-specific working directory on Proxmox; they are derived inputs, not a second inventory. The same setup block can be used after a host restart for a retained VM, but creation below must never be replayed over one.

```bash
REQUESTED_VMID=$(yq -er '.vms[strenv(VM_ID)].configuration.vmid' "$VALUES")
[[ "$REQUESTED_VMID" =~ ^[0-9]+$ ]]
export PVE_RUN="/run/bartl-base-$REQUESTED_VMID"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "install -d -m 0700 '$PVE_RUN'"
yq -o=json '{"node": .providers[strenv(PROVIDER)].scope.node,
  "configuration": .vms[strenv(VM_ID)].configuration}' "$VALUES" |
  ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/input.json'"
ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "umask 077; cat > '$PVE_RUN/administrator.pub'" < "$SSH_PUBLIC_KEY_FILE"
ssh -F "$PVE_SSH_CONFIG" -t "$PVE_SSH_HOST" "export PVE_RUN='$PVE_RUN'; exec bash -l"
```

The following commands run **in the Proxmox root shell**, not the future guest. `jq` is used only to read the selected inputs; install it from the host's configured repositories if absent:

```bash
set -euo pipefail
umask 077
command -v jq >/dev/null || { apt-get update; apt-get install -y --no-install-recommends jq; }
NODE=$(jq -er '.node' "$PVE_RUN/input.json")
test "$(hostname -s)" = "$NODE"
VMID=$(jq -er '.configuration.vmid' "$PVE_RUN/input.json")
VM_NAME=$(jq -er '.configuration.name' "$PVE_RUN/input.json")
CORES=$(jq -er '.configuration.cores' "$PVE_RUN/input.json")
MEMORY=$(jq -er '.configuration.memoryMiB' "$PVE_RUN/input.json")
DISK=$(jq -er '.configuration.diskGiB' "$PVE_RUN/input.json")
STORAGE=$(jq -er '.configuration.storage' "$PVE_RUN/input.json")
BRIDGE=$(jq -er '.configuration.bridge' "$PVE_RUN/input.json")
IP_CIDR=$(jq -er '.configuration.ipv4CIDR' "$PVE_RUN/input.json")
GATEWAY=$(jq -er '.configuration.gatewayIPv4' "$PVE_RUN/input.json")
DNS=$(jq -er '.configuration.dnsServer' "$PVE_RUN/input.json")
IMAGE=$(jq -er '.configuration.image' "$PVE_RUN/input.json")
IMAGE_SHA512=$(jq -er '.configuration.imageSHA512' "$PVE_RUN/input.json")
free -h
pvesm status --storage "$STORAGE"
ip -br address
ip route
pvesh get /cluster/resources --type vm --output-format json |
  jq -e --argjson vmid "$VMID" 'all(.[]; .vmid != $vmid)'
```

Require sufficient physical RAM and real storage headroom, the intended active bridge, unused VMID and an unused guest address. Thin provisioning is not available physical capacity. Check the router/DHCP/static-address inventory; a failed ping does not prove that an address is free. For a LAN-only profile, verify that existing router and hypervisor policy does not expose the guest/API through WAN forwarding or globally routed IPv6. Do not proceed until the selected access policy is established.

## Download and verify the guest image

Still on Proxmox, retain the dated image in a cache distinct from VM disks. An interrupted download does not become an importable image:

```bash
CACHE=/var/lib/vz/template/iso/bartl-base
install -d -m 0700 "$CACHE"
IMAGE_FILE="$CACHE/${IMAGE##*/}"
if test ! -f "$IMAGE_FILE"; then
  curl --fail --location --proto '=https' --tlsv1.2 "$IMAGE" -o "$IMAGE_FILE.part"
  printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE.part" | sha512sum -c -
  mv "$IMAGE_FILE.part" "$IMAGE_FILE"
fi
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" | sha512sum -c -
qemu-img info --output=json "$IMAGE_FILE" |
  jq -e --argjson gib "$DISK" '.format == "qcow2" and
    (."virtual-size" <= ($gib * 1073741824)) and
    (."backing-filename" == null)'
```

Do not import an image with an unexpected checksum, format or backing-file dependency. Cache availability does not qualify the guest or cluster.

## Create and record the VM

On Proxmox, create the empty VM without starting it. Record the native UUID immediately after creation:

```bash
qm create "$VMID" --name "$VM_NAME" --ostype l26 --cpu host --cores "$CORES" \
  --memory "$MEMORY" --balloon 0 --net0 "virtio,bridge=$BRIDGE" \
  --scsihw virtio-scsi-pci --serial0 socket --vga serial0 --onboot 0
pvesh get "/nodes/$NODE/qemu/$VMID/config" --output-format json > "$PVE_RUN/created.json"
exit
```

Back **on the workstation**, retain the returned identity before importing disks or starting the VM:

```bash
CREATED=$(ssh -F "$PVE_SSH_CONFIG" "$PVE_SSH_HOST" "cat '$PVE_RUN/created.json'")
export OBSERVED
OBSERVED=$(jq -ce --argjson vmid "$REQUESTED_VMID" '{vmid: $vmid, name: .name,
  smbiosUUID: (.smbios1 | capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid)}' <<< "$CREATED")
yq -i '.vms[strenv(VM_ID)].observed = (strenv(OBSERVED) | from_json)' "$VALUES"
git -C "$BASE_REPO" rev-parse HEAD > "$CLUSTER_WORK_DIR/source-revision"
```

If creation or recording is interrupted, inspect the native VM and the retained result before continuing. Never create a second VM to hide an uncertain first result. The selected VMID is not sufficient proof that a later VM occupying that ID is ours; retain and compare its UUID.

After recording the created identity, open a fresh Proxmox root shell from the workstation. Supply its retained UUID explicitly; do not assume variables from the exited remote shell survived:

```bash
EXPECTED_UUID=$(yq -er '.vms[strenv(VM_ID)].observed.smbiosUUID' "$VALUES")
[[ "$EXPECTED_UUID" =~ ^[0-9A-Fa-f-]+$ ]]
ssh -F "$PVE_SSH_CONFIG" -t "$PVE_SSH_HOST" \
  "export PVE_RUN='$PVE_RUN' EXPECTED_UUID='$EXPECTED_UUID'; exec bash -l"
```

In that **new Proxmox root shell**, reload only the inputs needed for disk import and first boot, then check the live identity and cached image before changing the VM:

```bash
set -euo pipefail
NODE=$(jq -er '.node' "$PVE_RUN/input.json")
test "$(hostname -s)" = "$NODE"
VMID=$(jq -er '.configuration.vmid' "$PVE_RUN/input.json")
DISK=$(jq -er '.configuration.diskGiB' "$PVE_RUN/input.json")
STORAGE=$(jq -er '.configuration.storage' "$PVE_RUN/input.json")
IP_CIDR=$(jq -er '.configuration.ipv4CIDR' "$PVE_RUN/input.json")
GATEWAY=$(jq -er '.configuration.gatewayIPv4' "$PVE_RUN/input.json")
DNS=$(jq -er '.configuration.dnsServer' "$PVE_RUN/input.json")
IMAGE=$(jq -er '.configuration.image' "$PVE_RUN/input.json")
IMAGE_SHA512=$(jq -er '.configuration.imageSHA512' "$PVE_RUN/input.json")
IMAGE_FILE="/var/lib/vz/template/iso/bartl-base/${IMAGE##*/}"
pvesh get "/nodes/$NODE/qemu/$VMID/config" --output-format json |
  jq -e --arg uuid "$EXPECTED_UUID" '.smbios1 |
    capture("(?:^|,)uuid=(?<uuid>[0-9A-Fa-f-]+)(?:,|$)").uuid == $uuid'
printf '%s  %s\n' "$IMAGE_SHA512" "$IMAGE_FILE" | sha512sum -c -
qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$IMAGE_FILE,discard=on"
qm disk resize "$VMID" scsi0 "${DISK}G"
qm set "$VMID" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
  --ciuser debian --sshkeys "$PVE_RUN/administrator.pub" \
  --ipconfig0 "ip=$IP_CIDR,gw=$GATEWAY" --nameserver "$DNS"
qm cloudinit dump "$VMID" network
qm config "$VMID"
qm start "$VMID"
exit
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
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o StrictHostKeyChecking=ask "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

Confirm the VMID, UUID and address against the retained Proxmox result before accepting the first host-key prompt. This is explicit trust on first use; a route/ping alone does not establish identity. If the guest prints a host-key fingerprint to its Proxmox console, compare it. Later unexpected changes stop access rather than using a new empty trust file.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" '
  set -e
  . /etc/os-release
  test "$ID" = debian && test "$VERSION_ID" = 13
  test "$(uname -m)" = x86_64
  sudo -n true
  ip -br -4 address
  ip route
  getent ahostsv4 deb.debian.org
  curl --fail --silent --show-error --head https://get.k3s.io >/dev/null
  df -h /
  free -h
'
```

Require the selected guest IPv4, expected default route and DNS, successful verified HTTPS egress, sudo access, and sufficient guest disk/RAM. Inspect failure at the owning router/host/guest boundary; do not replace the routed LAN with NAT or open public ports merely to pass this check. Local access to the hypervisor is not this guest test.

Keep automatic startup disabled while preparing or diagnosing the guest. After the checks above succeed, enable it for the prepared VM from the workstation, checking the retained native identity first:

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
```

Continue at the next prompt, then follow [Install K3s](k3s.md#install-k3s). This cluster scope clears Proxmox fields. The common procedure consumes the retained API address, guest SSH binding and declared environment, not hypervisor access or credentials. An endpoint recorded before bootstrap is a target binding, not a claim that the API is already running.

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
