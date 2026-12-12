import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Run the actual record-writing commands, without provider calls or guest work.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'base-naming-'));
const values = path.join(temporary, 'installation.yaml');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const env = { PATH: process.env.PATH, HOME: temporary, VALUES: values,
  CUSTOMER_ID: 'acme', INSTALLATION_ID: 'production', NEW_VM_ID: 'vm-37',
  CLUSTER_LOCATION: 'hel1', CLUSTER_SERVER_TYPE: 'cpx32',
  IMAGE: 'https://example.invalid/debian.qcow2', IMAGE_SHA512: 'a'.repeat(128),
  NEW_VMID: '100', VM_CORES: '4', VM_MEMORY_MIB: '10240', VM_DISK_GIB: '200',
  VM_STORAGE: 'local-zfs', VM_BRIDGE: 'vmbr0', VM_IPV4_CIDR: '10.10.10.10/24',
  VM_GATEWAY: '10.10.10.1', VM_DNS: '192.168.178.1', ALLOWED_IPV4_CIDRS: '["10.10.10.0/24"]',
  WORK_DIR: temporary, CLUSTER_WORK_DIR: temporary, CLUSTER_ID: 'cluster-1', API_IPV4: '192.0.2.10' };
const execute = source => spawnSync('bash', ['-euo', 'pipefail', '-c', source],
  { env, cwd: temporary, encoding: 'utf8' });
const record = () => {
  const result = spawnSync('yq', ['-o=json', '.', values], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

try {
  for (const provider of ['hetzner', 'proxmox']) {
    const text = read(`docs/${provider}.md`);
    const block = [...text.matchAll(/^```bash\n([\s\S]*?)^```/gm)]
      .map(match => match[1]).find(source => source.includes('.vms[strenv(NEW_VM_ID)] = {'));
    assert.ok(block, `${provider}: missing creation record`);
    const guard = block.match(/^\[\[ "\$NEW_CLUSTER_ID" =~ .*\]\]$/m)?.[0];
    const command = block.match(/yq -i '[\s\S]*?' "\$VALUES"/)?.[0];
    assert.ok(guard && command, `${provider}: missing cluster-number check or record command`);
    const source = `${guard}\n${command}`;
    env.CLUSTER_PROVIDER = provider;
    for (const [customer, number] of [['acme', 1], ['acme', 2], ['example-customer', 12]]) {
      env.CUSTOMER_ID = customer;
      env.NEW_CLUSTER_ID = `cluster-${number}`;
      const initial = { schemaVersion: 1, customer, installation: 'production',
        vms: { retained: { configuration: { name: 'legacy-hostname' } } },
        clusters: { retained: { nodes: { retained: { role: 'server' } } } } };
      fs.writeFileSync(values, JSON.stringify(initial));
      const result = execute(source);
      assert.equal(result.status, 0, `${provider}: ${result.stderr}`);
      const actual = record();
      assert.equal(actual.vms['vm-37'].configuration.name, `${customer}-c${number}n1`);
      assert.equal(actual.clusters[env.NEW_CLUSTER_ID].kubeconfig.context,
        `${customer}-production-cluster-${number}`);
      assert.deepEqual(actual.vms.retained, initial.vms.retained);
      assert.deepEqual(actual.clusters.retained, initial.clusters.retained);
    }
    for (const invalid of ['', 'production', 'cluster-0', 'cluster-01', 'cluster--1', 'cluster-1-extra']) {
      env.NEW_CLUSTER_ID = invalid;
      const before = fs.readFileSync(values, 'utf8');
      assert.notEqual(execute(source).status, 0, `${provider}: accepted ${invalid}`);
      assert.equal(fs.readFileSync(values, 'utf8'), before, 'Invalid input changed the record');
    }
    const hostnameCheck = text.split('\n').find(line => line.startsWith('test "$(ssh ') && line.includes('hostname -s'));
    assert.ok(hostnameCheck, `${provider}: guest hostname must match the retained name`);
    env.VM_NAME = 'acme-c2n1';
    for (const hostname of ['acme-c2n1', 'wrong-hostname']) {
      env.GUEST_HOSTNAME = hostname;
      const result = execute(`ssh() { [ "$1" = -F ] && [ "$2" = "$WORK_DIR/ssh.config" ] || return 1; printf '%s\\n' "$GUEST_HOSTNAME"; }\n${hostnameCheck}`);
      assert.equal(result.status === 0, hostname === env.VM_NAME, `${provider}: hostname handoff`);
    }
  }
  const common = read('docs/k3s.md');
  const profile = [...common.matchAll(/^```bash\n([\s\S]*?)^```/gm)]
    .map(match => match[1]).find(source => source.includes("export K3S_VERSION="));
  assert.ok(profile, 'Missing retained K3s profile selection');
  fs.writeFileSync(values, JSON.stringify({ clusters: { 'cluster-1': { configuration: { distribution: 'k3s' } } } }));
  const selected = execute(profile);
  assert.equal(selected.status, 0, selected.stderr);
  const configuration = record().clusters['cluster-1'].configuration;
  assert.equal(configuration.version, 'v1.36.5+k3s1');
  const bootstrap = common.match(/^INSTALL_K3S_VERSION=[^\n]*\\\n(?:[^\n]*\\\n)*[^\n]+/m)?.[0];
  assert.ok(bootstrap, 'Missing native K3s install command');
  env.K3S_VERSION = configuration.version;
  env.GUEST_HOSTNAME = 'acme-c12n1';
  const result = execute(`hostname() { printf '%s\\n' "$GUEST_HOSTNAME"; }\nsh() { printf '%s\\n' "$INSTALL_K3S_VERSION" "$@"; }\n${bootstrap}`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [configuration.version, './k3s-install.sh', 'server',
    '--node-name', 'acme-c12n1', '--write-kubeconfig-mode=600', '--tls-san', '192.0.2.10',
    '--cluster-cidr', configuration.clusterCIDR, '--service-cidr', configuration.serviceCIDR]);
  console.log('PASS: both provider naming recipes, stable numbered clusters, retained legacy names, guest hostname checks and explicit K3s node identity; no infrastructure calls.');
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
