# Hetzner single-node VM

Start at the [Base README](../README.md#get-the-base-recipe), select or create the installation, then follow this provider procedure. Use workstation Bash with direnv enabled and the [Hetzner tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#hetzner-operations). Creation needs an unused managed Debian 13 amd64 VM record and permission to create the VM, primary IPs and dedicated firewall in the selected project.

## Register the Hetzner project

Inspect the recorded providers:

```bash
yq '.providers // {}' "$VALUES"
```

If the intended project is already recorded, keep its entry name for the cluster configuration below and skip the registration block.

Otherwise, choose an unused entry name and the Hetzner project:

```bash
export PROVIDER_ENTRY=hetzner
export HETZNER_PROJECT=acme

yq -i '.providers[strenv(PROVIDER_ENTRY)] = {
  "type": "hetzner",
  "scope": {"project": strenv(HETZNER_PROJECT)},
  "credentials": {"environment": "HCLOUD_TOKEN"}
}' "$VALUES"
```

`HETZNER_PROJECT` records the intended project; it does not select it. The token supplied when provisioning determines the actual project.

## Define the new cluster

Choose identifiers for the new cluster and VM, an existing provider entry, and the server location and size. For a second cluster, use `cluster-2` and `vm-2`.

```bash
export NEW_CLUSTER_ID=cluster-1
export NEW_VM_ID=vm-1
export CLUSTER_PROVIDER=hetzner
export CLUSTER_LOCATION=hel1
export CLUSTER_SERVER_TYPE=cpx32
```

Record the new VM and cluster:

```bash
yq -i '
  .vms[strenv(NEW_VM_ID)] = {
    "provider": strenv(CLUSTER_PROVIDER),
    "ownership": "managed",
    "configuration": {
      "name": (strenv(INSTALLATION_ID) + "-" + strenv(NEW_CLUSTER_ID)),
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
eval "$(direnv export bash)"
```

The explicit export loads the selector even in Bash without an interactive prompt hook. The `base/` selector adds Hetzner machine context; cluster and application selectors load only Kubernetes access. This procedure provisions `debian-13` explicitly; changing a recorded image or cluster configuration field does not change these commands. Creation below is for unprovisioned entries; if resources already exist, use their recorded identities rather than repeating creation.

## Create the VM with Hetzner

Supply the token for the selected provider's project:

```bash
export HCLOUD_TOKEN="CHANGE_TO_ACTUAL_TOKEN"
```

Select the SSH key to install on the VM and its matching local private key:

```bash
hcloud ssh-key list
export SSH_KEY_NAME=acme-admin
export SSH_IDENTITY_FILE="$HOME/.ssh/acme-admin"
```

Confirm that the fingerprints match:

```bash
hcloud ssh-key describe "$SSH_KEY_NAME"
ssh-keygen -E md5 -lf "$SSH_IDENTITY_FILE"
```

Inspect the selected server size and location:

```bash
hcloud server-type describe "$SERVER_TYPE"
hcloud location describe "$LOCATION"
```


```bash
hcloud server list --output json |
  jq -e --arg name "$VM_NAME" 'all(.[]; .name != $name)'
```
Confirm the selected size/location and that `VM_NAME` is unused in this project.

This Hetzner profile admits SSH/API from your current public IPv4 only and HTTP/HTTPS from public IPv4/IPv6 clients. Confirm that these are the authorized administrator and application networks before continuing. This is a provider-profile access decision, not a requirement of cert-manager or a choice of certificate issuer. Create a dedicated firewall. Record its ID immediately:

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
git -C "$BASE_REPO" rev-parse HEAD > "$CLUSTER_WORK_DIR/source-revision"
yq '.vms[strenv(VM_ID)].observed' "$VALUES"
eval "$(direnv export bash)"
```

If creation succeeds but recording fails, retain the output and reconcile the record through the provider API. Do not create another VM.

## Prepare SSH access

On the workstation, configure SSH with your administrator identity and a host-key file bound to this observed Hetzner server ID. An authorized replacement can reuse an address without inheriting the deleted VM's trust:

```bash
HOST=$(yq -er '.vms[strenv(VM_ID)].observed.primaryIPv4.address' "$VALUES")
hcloud server describe "$ID" --output json |
  jq -e --arg id "$ID" --arg address "$HOST" --arg name "$VM_NAME" \
    '(.id | tostring) == $id and .name == $name and .public_net.ipv4.ip == $address'
cat > "$CLUSTER_WORK_DIR/ssh.config" <<EOF
Host $CLUSTER_ID-node1
    HostName $HOST
    User root
    IdentityFile "$SSH_IDENTITY_FILE"
    IdentitiesOnly yes
    BatchMode yes
    ConnectTimeout 10
    UserKnownHostsFile "$CLUSTER_WORK_DIR/known_hosts-$ID"
    HostKeyAlgorithms ssh-ed25519
    StrictHostKeyChecking yes
EOF
```

After the native provider check above, explicitly trust this VM's first SSH connection with OpenSSH's `accept-new`. This is trust on first use, not independent host-key attestation. It needs no confirmation prompt or askpass helper; later connections to the same server ID reject changed keys. An unexpected key change requires investigation, not another empty trust file.

```bash
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o StrictHostKeyChecking=accept-new "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

If the first connection times out or is refused during initial boot, confirm through `hcloud server describe "$ID"` and `hcloud firewall describe "$FIREWALL_ID"` that the same server is running at the recorded address with the intended administrator rule applied. Then wait once and repeat the first-use command:

```bash
sleep 30
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -o StrictHostKeyChecking=accept-new "$CLUSTER_ID-node1" 'cloud-init status --wait'
```

If this attempt also fails, stop and diagnose the provider/network/guest boundary; do not broaden access or create a replacement. Authentication and host-key failures require investigation immediately, not a boot retry.

## Verify the provider

In the provider `base/` directory with the selected project's `HCLOUD_TOKEN` supplied:

```bash
hcloud server describe "$ID"
hcloud firewall describe "$FIREWALL_ID"
hcloud server describe "$ID" --output json |
  jq -e --arg id "$ID" --arg address "$HOST" --arg name "$VM_NAME" \
    '(.id | tostring) == $id and .name == $name and .public_net.ipv4.ip == $address
     and .image.os_flavor == "debian" and .image.os_version == "13"
     and .server_type.architecture == "x86"'
ADMIN_IPV4=$(curl --ipv4 --fail --silent --show-error https://api.ipify.org)
hcloud firewall describe "$FIREWALL_ID" --output json |
  jq -e --arg source "$ADMIN_IPV4/32" '
    (.rules | length) == 4 and
    all(.rules[]; .direction == "in" and .protocol == "tcp" and
      (if .port == "22" or .port == "6443" then .source_ips == [$source]
       elif .port == "80" or .port == "443" then
         (.source_ips | sort) == (["0.0.0.0/0", "::/0"] | sort)
       else false end))'
hcloud server describe "$ID" --output json |
  jq -e --arg firewall "$FIREWALL_ID" '
    .public_net.firewalls | length == 1 and
    all(.[]; (.id | tostring) == $firewall and .status == "applied")'
ssh -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" 'bash -se' <<'REMOTE'
. /etc/os-release
test "$ID" = debian
test "$VERSION_ID" = 13
test "$(dpkg --print-architecture)" = amd64
lscpu
free -h
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS
df -h /
ip -4 address
ip -6 address
ip route
getent ahostsv4 deb.debian.org
getent ahostsv4 registry-1.docker.io
for url in https://deb.debian.org/debian/ https://get.k3s.io/ https://charts.jetstack.io/index.yaml; do
  curl --fail --silent --show-error --location --output /dev/null --max-time 60 "$url"
done
# The registry's normal unauthenticated API challenge is HTTP 401.
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --max-time 60 https://registry-1.docker.io/v2/)" = 401
REMOTE
```

Require the recorded Debian 13 amd64 server, its expected address and selected compute/disk capacity. The dedicated firewall must be attached to this VM, with TCP 22/6443 restricted to the authorized administrator IPv4/32 and TCP 80/443 public in this profile. No other attached rule may expose the API. Confirm outbound DNS and HTTPS access for Debian packages, the pinned K3s installer, image registries and charts. Application-specific dependencies may need additional egress. Node-local disk capacity must cover the selected applications, image downloads and reconstruction staging; this VM provides no replicated storage or host-loss persistence.

## Continue with K3s

The provider handoff is one recorded self-managed single-node cluster, its observed `https://IPv4:6443` API endpoint, and retained SSH access in `$WORK_DIR/clusters/$CLUSTER_ID/base`. The SSH alias `$CLUSTER_ID-node1` uses root and a host-key file bound to the observed native server identity. Retain the accepted host key and verify the identity/address before proceeding; do not reset trust on an unexplained key change.

Enter cluster scope, not provider `base/` scope:

```bash
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
unset HCLOUD_TOKEN HETZNER_ACME_TOKEN DESEC_FKE_SYSTEMS_ROOT
```

Continue at the next prompt with [Install K3s](k3s.md#install-k3s). Shared installation does not need the provider token or machine-context variables. Retain the verified capacity, persistence, administrator/client networks and external DNS/egress requirements with the installation's operating decisions.

## If your public IP changed

Start in the [prepared cluster directory](../README.md#work-with-an-existing-cluster). Supply the selected Hetzner project's `HCLOUD_TOKEN`, enter machine scope and continue at the next prompt:

```bash
cd "$CLUSTER_WORK_DIR"
eval "$(direnv export bash)"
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

Require TCP 22/6443 to allow only your new IPv4/32; resolve overlapping rules before relying on the restriction. Return to cluster scope with `cd ..; eval "$(direnv export bash)"`, then continue with [Connect](../README.md#connect).

## Additional live qualification

This optional exercise qualifies the provider access policy; it is not required for ordinary installation. After common installation, prepare a unique endpoint using [Temporary qualification DNS](qualification-dns.md), starting with its input block. Use a disposable cluster and synthetic data. Then determine the expected client address and enter credential-free cluster scope:

```bash
export EXPECTED_CLIENT_IPV4=$(curl --ipv4 --fail --silent --show-error https://api.ipify.org)
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
unset HCLOUD_TOKEN HETZNER_ACME_TOKEN DESEC_FKE_SYSTEMS_ROOT
```

Follow [common live qualification](qualification.md), which calls the management exercise below before fixture cleanup. Afterwards [remove the temporary DNS endpoint](qualification-dns.md#remove-the-temporary-endpoint-before-releasing-the-address) and prove authoritative absence before VM/IP removal.


### Deny and readmit management access

At the common qualification's provider-management checkpoint, return to provider scope and supply the project token again. First confirm native identity and the dedicated firewall's attachment and rules as in [Verify the provider](#verify-the-provider). Save the exact rules privately for restoration. The selected profile must have no overlapping management allow rule. The replacement below omits the two management rules while leaving public HTTP/HTTPS intact:

```bash
cd "$CLUSTER_WORK_DIR"
eval "$(direnv export bash)"
hcloud firewall describe "$FIREWALL_ID" --output json |
  jq '.rules' > "$CLUSTER_WORK_DIR/qualification-firewall-rules.json"
ssh -S none -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" true
kubectl --context "$KUBE_CONTEXT" --request-timeout=10s get --raw=/readyz
jq 'map(select(.direction != "in" or .protocol != "tcp" or
  (.port != "22" and .port != "6443")))' \
  "$CLUSTER_WORK_DIR/qualification-firewall-rules.json" |
  hcloud firewall replace-rules "$FIREWALL_ID" --rules-file -
sleep 10
if ssh -S none -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" true; then
  echo 'FAIL: denied SSH still reachable'; false
fi
if kubectl --context "$KUBE_CONTEXT" --request-timeout=10s get --raw=/readyz; then
  echo 'FAIL: denied API still reachable'; false
fi
curl --ipv4 --noproxy '*' --fail --max-time 15 "http://$QUALIFICATION_HOST/"
```

Require connection timeout/refusal, not an authentication, context or certificate error. Restore the exact saved rules even if a denial check fails; the provider API remains the independent recovery path:

```bash
hcloud firewall replace-rules "$FIREWALL_ID" \
  --rules-file "$CLUSTER_WORK_DIR/qualification-firewall-rules.json"
sleep 10
ssh -S none -F "$CLUSTER_WORK_DIR/ssh.config" "$CLUSTER_ID-node1" true
kubectl --context "$KUBE_CONTEXT" --request-timeout=10s get --raw=/readyz
hcloud firewall describe "$FIREWALL_ID"
hcloud firewall describe "$FIREWALL_ID" --output json |
  jq -S '.rules | sort_by(.direction, .protocol, .port)' > "$CLUSTER_WORK_DIR/qualification-firewall-restored.json"
jq -S 'sort_by(.direction, .protocol, .port)' \
  "$CLUSTER_WORK_DIR/qualification-firewall-rules.json" |
  cmp - "$CLUSTER_WORK_DIR/qualification-firewall-restored.json"
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
unset HCLOUD_TOKEN HETZNER_ACME_TOKEN DESEC_FKE_SYSTEMS_ROOT
```

Require successful independent SSH and API readmission. The rule inspection must also show no IPv6 management admission; this profile does not publish an AAAA record or admit IPv6 management. A test from this IPv4 client alone does not establish a separate IPv6 vantage-point result.


## Remove the selected cluster

This removes one fully provisioned single-node cluster created by this recipe: its VM, dedicated firewall and primary IPs. Deleting the VM destroys its node-local application data. Complete application removal or confirm source retirement, settle backup/data retention and remove the cluster's service DNS records first. Do not restart a retired source merely to uninstall it.

From the prepared cluster directory, select its machine context:

```bash
cd "$CLUSTER_WORK_DIR"
eval "$(direnv export bash)"
```

With the selected provider's `HCLOUD_TOKEN` supplied, inspect the selected resources:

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
  del(.operations.deployments[] | select(key as $id | $retired | contains([$id]))) |
  del(.operations.recovery.points[][] | select(.deployment as $id | $retired | contains([$id]))) |
  del(.deployments[] | select(.cluster == strenv(CLUSTER_ID))) |
  del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])
' "$VALUES"
cd "$WORK_DIR"
```

The deleted cluster and its deployments are removed from `installation.yaml`. Other infrastructure and stored backups remain unchanged.
