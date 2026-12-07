# Qualify a single-node Base

This is additional infrastructure qualification, not ordinary installation or an application rollout. Complete the [common K3s procedure](k3s.md) first. Obtain authorization for temporary synthetic workloads and one guest reboot. Keep the node and its provider access available until cleanup is verified. Do not reboot the hypervisor.

The provider path supplies an unused DNS A name in `QUALIFICATION_HOST` pointing to the observed API IPv4 and the workstation source IPv4 seen through the intended route in `EXPECTED_CLIENT_IPV4`. Use [temporary qualification DNS](qualification-dns.md) for the shared deSEC preparation/removal and the selected provider's management-exposure checks. Public and routed-LAN targets use these same tests; do not open public HTTP-01 for a LAN target. The echo endpoint uses plain HTTP and synthetic data only. This tests routing, not certificate issuance. All commands below run on the workstation.

## Select the prepared cluster

Enter the actual retained cluster directory, not `base/`, and activate it. Keep the provider token out of this shell; DNS/provider operations run separately. Choose the cluster directory once if starting in a new terminal:

```bash
cd "$WORK_DIR/clusters/$CLUSTER_ID"
eval "$(direnv export bash)"
set -euo pipefail
umask 077
: "${QUALIFICATION_HOST:?Supply the provider-prepared DNS name}"
: "${EXPECTED_CLIENT_IPV4:?Supply the observed workstation source IPv4}"
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")
HOST=${API_ENDPOINT#https://}
HOST=${HOST%:6443}
export QUALIFICATION_NS=base-qualification
if kubectl --context "$KUBE_CONTEXT" get namespace "$QUALIFICATION_NS" >/dev/null 2>&1; then
  printf 'Qualification namespace already exists; inspect it rather than overwrite it\n' >&2
  exit 1
fi
kubectl --context "$KUBE_CONTEXT" get --raw=/readyz
```

A failed API check stops creation; an observation error is not proof of an empty namespace. The name is reserved for this exercise. On an interrupted exercise inspect its resources and resume the missing check, not namespace creation.

## Create the temporary workloads

```bash
kubectl --context "$KUBE_CONTEXT" create namespace "$QUALIFICATION_NS"
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: local-path
  resources:
    requests:
      storage: 1Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: storage
spec:
  replicas: 1
  selector:
    matchLabels: {app: storage}
  template:
    metadata:
      labels: {app: storage}
    spec:
      containers:
      - name: storage
        image: busybox:1.37.0
        command: [sh, -c, 'sleep 86400']
        volumeMounts:
        - name: data
          mountPath: /data
      volumes:
      - name: data
        persistentVolumeClaim:
          claimName: data
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: echo
spec:
  replicas: 1
  selector:
    matchLabels: {app: echo}
  template:
    metadata:
      labels: {app: echo}
    spec:
      containers:
      - name: echo
        image: traefik/whoami:v1.11.0
        ports:
        - containerPort: 80
---
apiVersion: v1
kind: Service
metadata:
  name: echo
spec:
  selector: {app: echo}
  ports:
  - port: 80
    targetPort: 80
---
apiVersion: v1
kind: Pod
metadata:
  name: client
  labels: {role: client}
spec:
  containers:
  - name: client
    image: busybox:1.37.0
    command: [sh, -c, 'sleep 86400']
YAML
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" create ingress echo \
  --class=traefik --rule="$QUALIFICATION_HOST/*=echo:80"
for deployment in storage echo; do
  kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" rollout status "deployment/$deployment" --timeout=300s
done
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" wait pod/client --for=condition=Ready --timeout=180s
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" get pods -o json |
  jq '[.items[] | {name:.metadata.name,uid:.metadata.uid,images:[.status.containerStatuses[] | .imageID]}]'
```

Retain the resolved image identities with selected results, not just the mutable tags used to acquire these disposable test clients.

## Check DNS, ingress and source preservation

```bash
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec client -- nslookup kubernetes.default.svc.cluster.local
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec client -- wget -T 10 -qO- http://echo
RESPONSE=$(curl --ipv4 --noproxy '*' --fail --silent --show-error --max-time 15 "http://$QUALIFICATION_HOST/")
printf '%s\n' "$RESPONSE"
printf '%s\n' "$RESPONSE" | tr -d '\r' | grep -Fx "X-Real-Ip: $EXPECTED_CLIENT_IPV4"
printf '%s\n' "$RESPONSE" | tr -d '\r' | grep -Fx "X-Forwarded-For: $EXPECTED_CLIENT_IPV4"
```

Do not use `--resolve`, a hosts-file override or port forwarding to bypass missing DNS or the intended route. The backend's TCP peer is Traefik; its forwarded client fields must identify the real workstation, not a cluster bridge or node address.

## Check persistence through Pod replacement

```bash
PROBE="base-persistence-$(openssl rand -hex 16)"
printf '%s\n' "$PROBE" | kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec -i deployment/storage -- sh -c 'cat > /data/probe; sync'
BEFORE_UID=$(kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" get pod -l app=storage -o jsonpath='{.items[0].metadata.uid}')
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" rollout restart deployment/storage
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" rollout status deployment/storage --timeout=180s
AFTER_UID=$(kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" get pod -l app=storage -o json | jq -er '[.items[] | select(.metadata.deletionTimestamp == null)] | select(length == 1) | .[0].metadata.uid')
test "$BEFORE_UID" != "$AFTER_UID"
test "$(kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec deployment/storage -- cat /data/probe)" = "$PROBE"
printf 'Persistence passed across Pod %s -> %s\n' "$BEFORE_UID" "$AFTER_UID"
```

## Check actual NetworkPolicy traffic

The existing positive request above is the control. This policy selects only the disposable echo workload. Wait briefly for policy reconciliation, then require denied traffic and explicit readmission:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" apply -f - <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: echo-isolation
spec:
  podSelector:
    matchLabels: {app: echo}
  policyTypes: [Ingress]
  ingress: []
YAML
sleep 5
if kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec client -- wget -T 5 -qO- http://echo; then
  printf 'FAIL: denied traffic reached echo\n' >&2
  exit 1
fi
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" get pod client -o json | jq -e 'any(.status.conditions[]; .type == "Ready" and .status == "True")'
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" rollout status deployment/echo --timeout=60s
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" patch networkpolicy echo-isolation --type=merge \
  -p '{"spec":{"ingress":[{"from":[{"podSelector":{"matchLabels":{"role":"client"}}}],"ports":[{"protocol":"TCP","port":80}]}]}}'
sleep 5
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" exec client -- wget -T 10 -qO- http://echo
kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" delete networkpolicy echo-isolation
```

A failed request alone is not policy proof: require the before/after positive controls and healthy client/server, and inspect any unexpected error before accepting denial.

## Check fresh-shell resumption

This opens a clean Bash process using retained configuration and independently available SSH. No creation-shell Kubernetes target or provider credential is passed:

```bash
env -i HOME="$HOME" USER="$USER" PATH="$PATH" SSH_AUTH_SOCK="${SSH_AUTH_SOCK:-}" \
  CLUSTER_DIRECTORY="$WORK_DIR/clusters/$CLUSTER_ID" bash --noprofile --norc <<'FRESH'
set -euo pipefail
cd "$CLUSTER_DIRECTORY"
eval "$(direnv export bash)"
test -z "${PROVIDER:-}${VM_ID:-}${HCLOUD_TOKEN:-}${PVE_SSH_CONFIG:-}"
kubectl --context "$KUBE_CONTEXT" get --raw=/readyz
kubectl --context "$KUBE_CONTEXT" get nodes
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" 'hostname; cat /proc/sys/kernel/random/boot_id'
FRESH
```

## Check controlled guest reboot

Keep the synthetic PVC for the reboot check. The SSH session may disconnect during reboot; only the changed boot ID plus restored useful access establishes recovery. API readiness and cached Pod/Deployment conditions can return before the kubelet recreates its containers. Wait for actual storage readback and ingress as well. Transport/startup unavailability is retried within the bounded loop; a successful read with wrong data or a wrong client source fails immediately:

```bash
BOOT_BEFORE=$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" cat /proc/sys/kernel/random/boot_id)
ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes "$CLUSTER_ID-node1" \
  'if [ "$(id -u)" -eq 0 ]; then systemctl reboot; else sudo -n systemctl reboot; fi' || true
RECOVERED=false
for attempt in $(seq 1 60); do
  sleep 5
  BOOT_AFTER=$(ssh -F "$CLUSTER_WORK_DIR/ssh.config" -S none -o BatchMode=yes -o ConnectTimeout=3 "$CLUSTER_ID-node1" cat /proc/sys/kernel/random/boot_id 2>/dev/null) || continue
  test "$BOOT_AFTER" != "$BOOT_BEFORE" || continue
  kubectl --context "$KUBE_CONTEXT" --request-timeout=5s get --raw=/readyz || continue
  READBACK=$(kubectl --context "$KUBE_CONTEXT" --request-timeout=5s -n "$QUALIFICATION_NS" exec deployment/storage -- cat /data/probe) || continue
  test "$READBACK" = "$PROBE"
  RESPONSE=$(curl --ipv4 --noproxy '*' --fail --silent --show-error --max-time 10 "http://$QUALIFICATION_HOST/") || continue
  printf '%s\n' "$RESPONSE" | tr -d '\r' | grep -Fx "X-Real-Ip: $EXPECTED_CLIENT_IPV4"
  RECOVERED=true
  break
done
test "$RECOVERED" = true
kubectl --context "$KUBE_CONTEXT" wait node --all --for=condition=Ready --timeout=180s
for deployment in storage echo; do
  kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" rollout status "deployment/$deployment" --timeout=180s
done
test "$READBACK" = "$PROBE"
printf 'Guest boot changed %s -> %s; storage and access recovered\n' "$BOOT_BEFORE" "$BOOT_AFTER"
```

Repeat the [platform checks](k3s.md#verify-the-base) after recovery. If interrupted, inspect the existing guest and cluster; never turn a failed reboot check into authorization to recreate the VM.

## Remove fixtures and hand back

First perform the provider's management-exposure checks while the HTTP echo is still available as a positive control. Then remove only this exercise's namespace and verify local-path reclamation:

```bash
PV=$(kubectl --context "$KUBE_CONTEXT" -n "$QUALIFICATION_NS" get pvc data -o jsonpath='{.spec.volumeName}')
kubectl --context "$KUBE_CONTEXT" delete namespace "$QUALIFICATION_NS" --wait=true --timeout=180s
kubectl --context "$KUBE_CONTEXT" wait --for=delete "pv/$PV" --timeout=180s
kubectl --context "$KUBE_CONTEXT" get nodes
```

Remove the test DNS record through [temporary qualification DNS](qualification-dns.md#remove-the-temporary-endpoint-before-releasing-the-address) and require authoritative absence. A retained VM keeps its ordinary selectors, SSH binding, kubeconfig and operational record; only fixtures disappear. A disposable VM follows its provider removal procedure **after** DNS absence is established. Keep selected results at the integration/evidence owner, not in the installation inventory. Certificate issuance, application integration and production acceptance remain separate.
