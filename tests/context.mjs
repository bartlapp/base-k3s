import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Exercise actual direnv transitions without contacting a provider or Kubernetes.
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'base-context-')));
const installation = path.join(temporary, 'installation with spaces');
const environment = { ...process.env, DIRENV_CONFIG: path.join(temporary, 'config'),
  XDG_DATA_HOME: path.join(temporary, 'data'), KUBECONFIG: '/prior/kubeconfig' };
for (const key of Object.keys(environment)) {
  if (key.startsWith('DIRENV_') && key !== 'DIRENV_CONFIG') delete environment[key];
}
delete environment.BARTL_SHELL_SESSION;
const machineFields = ['VM_ID', 'VM_NAME', 'PROVIDER', 'ID', 'IPV4_ID', 'IPV6_ID', 'FIREWALL_ID', 'LOCATION', 'SERVER_TYPE',
  'PVE_NODE', 'PVE_SSH_HOST', 'PVE_SSH_CONFIG', 'VMID'];
for (const key of [...machineFields, 'WORK_DIR', 'CLUSTER_ID', 'DEPLOYMENT']) delete environment[key];
function command(program, args, cwd) {
  const result = spawnSync(program, args, { cwd, env: environment, encoding: 'utf8' });
  assert.equal(result.status, 0, `${program} ${args.join(' ')}\n${result.stderr}`);
  return result.stdout;
}
function enter(directory) {
  const changes = JSON.parse(command('direnv', ['export', 'json'], directory) || '{}');
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete environment[key]; else environment[key] = value;
  }
}
async function selector(directory, text) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, '.envrc'), text);
  command('direnv', ['allow', directory], directory);
}
function noMachine() {
  for (const key of machineFields) assert.equal(environment[key], undefined, key);
}
const record = {
  schemaVersion: 1, customer: 'acme', installation: 'acme', dns: { root: 'acme.fke.systems' },
  providers: {
    hetzner: { type: 'hetzner', scope: { project: 'acme' }, credentials: { environment: 'HCLOUD_TOKEN' } },
    aws: { type: 'aws', scope: { accountId: '123456789012', region: 'eu-central-1' }, credentials: { environment: 'AWS_PROFILE' } },
    proxmox: { type: 'proxmox', scope: { node: 'pve-example', sshHost: 'pve-lab' },
      credentials: { file: '/independently retained/ssh/config' } },
  },
  vms: {
    h: { provider: 'hetzner', ownership: 'managed', configuration: { name: 'retained-host', location: 'hel1', serverType: 'cpx32', image: 'debian-13' },
      observed: { server: { id: 101 }, primaryIPv4: { id: 102, ownership: 'managed' }, primaryIPv6: { id: 103, ownership: 'managed' } } },
    a: { provider: 'aws', ownership: 'external', configuration: { name: 'external-k3s', instanceType: 't3.large', image: 'ami-example', availabilityZone: 'eu-central-1a' } },
    p: { provider: 'proxmox', ownership: 'managed', configuration: { name: 'retained-proxmox', vmid: 100 },
      observed: { vmid: 101, name: 'actual-proxmox', ipv4: '192.0.2.10', smbiosUUID: 'f9c10e54-534e-4ad8-b706-8c790c24b675' } },
    desired: { provider: 'proxmox', ownership: 'managed', configuration: { name: 'desired-proxmox', vmid: 102 } },
  },
  clusters: {
    h: { management: 'self-managed', ownership: 'managed', nodes: { h: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'retained-hetzner' },
      observed: { firewalls: { admin: { type: 'hetzner', provider: 'hetzner', ownership: 'managed', id: 104 } } } },
    a: { management: 'self-managed', ownership: 'external', nodes: { a: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'external-k3s' } },
    p: { management: 'self-managed', ownership: 'managed', nodes: { p: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'retained-proxmox' } },
    desired: { management: 'self-managed', ownership: 'managed', nodes: { desired: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'desired-proxmox' } },
    multi: { management: 'self-managed', ownership: 'managed', nodes: { p: { role: 'server' }, desired: { role: 'agent' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'multi-proxmox' } },
  },
  services: { restic: {} }, packages: { restic: { version: '0.3.0', chart: 'oci://ghcr.io/bartlapp/bartl-restic' } },
  deployments: { restic: { instance: 'restic', cluster: 'a', namespace: 'backup', release: 'backup', package: 'restic' } },
};
try {
  await fs.mkdir(installation, { recursive: true });
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  await selector(installation, await fs.readFile(new URL('../installation.envrc', import.meta.url), 'utf8'));
  const h = path.join(installation, 'clusters/h');
  const a = path.join(installation, 'clusters/a');
  const p = path.join(installation, 'clusters/p');
  const desired = path.join(installation, 'clusters/desired');
  const multi = path.join(installation, 'clusters/multi');
  for (const directory of [h, a, p, desired, multi]) await selector(directory, 'source_env ../../.envrc\nload_cluster "${PWD##*/}"\n');
  const base = path.join(h, 'base');
  const application = path.join(a, 'applications/restic');
  await selector(base, 'source_env ../.envrc\nload_hetzner\n');
  await selector(application, 'source_env ../../.envrc\nload_deployment restic\n');
  const proxmoxBase = path.join(p, 'base');
  const desiredBase = path.join(desired, 'base');
  await selector(proxmoxBase, 'source_env ../.envrc\nload_proxmox\n');
  await selector(desiredBase, 'source_env ../.envrc\nload_proxmox\n');
  enter(proxmoxBase);
  assert.equal(environment.VM_ID, 'p');
  assert.equal(environment.VM_NAME, 'retained-proxmox');
  assert.equal(environment.PROVIDER, 'proxmox');
  assert.equal(environment.PVE_NODE, 'pve-example');
  assert.equal(environment.PVE_SSH_HOST, 'pve-lab');
  assert.equal(environment.PVE_SSH_CONFIG, '/independently retained/ssh/config');
  record.providers.proxmox.credentials.file = 'proxmox-admin.config';
  record.sshAccess = { identities: { admin: { publicKey: 'ssh-ed25519 AAAA fixture', publicKeyFile: 'proxmox.pub' } },
    endpoints: { provider: { owner: { kind: 'provider', id: 'proxmox' }, aliases: ['pve-lab'],
      host: '192.0.2.1', user: 'root', identity: 'admin',
      configFile: 'proxmox-admin.config' } } };
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  assert.equal(command('direnv', ['exec', proxmoxBase, 'bash', '-c', 'printf %s "$PVE_SSH_CONFIG"'], proxmoxBase),
    path.join(installation, 'proxmox-admin.config'), 'relative provider config relocates with the installation');
  enter(proxmoxBase);
  const providerConfig = await fs.readFile(path.join(installation, 'proxmox-admin.config'), 'utf8');
  enter(installation);
  record.sshAccess.identities.admin.publicKeyFile = '.envrc';
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  enter(proxmoxBase);
  assert.equal(environment.CLUSTER_ID, 'p', 'disabled provider access is published without failing direnv and rolling back selection');
  for (const key of ['PVE_NODE', 'PVE_SSH_HOST', 'PVE_SSH_CONFIG', 'VMID']) assert.equal(environment[key], undefined,
    'failed public projection cannot re-export stale provider access or restore prior direnv state');
  assert.equal(await fs.readFile(path.join(installation, 'proxmox-admin.config'), 'utf8'), providerConfig);
  enter(installation);
  record.sshAccess.identities.admin.publicKeyFile = 'proxmox.pub';
  record.providers.proxmox.credentials.file = '/independently retained/ssh/config';
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  enter(proxmoxBase);
  assert.equal(environment.VMID, '101'); // Never use desired configuration.vmid for actual identity.
  const detour = command('direnv', ['exec', p, 'bash', '-c',
    'set -euo pipefail; ACCESS_CLUSTER_DIRECTORY="$WORK_DIR/clusters/$CLUSTER_ID"; cd "$WORK_DIR"; eval "$(direnv export bash)"; test -z "${CLUSTER_ID:-}"; cd "$ACCESS_CLUSTER_DIRECTORY"; printf "%s" "$PWD"'], p);
  assert.equal(detour, p, 'saved cluster path survives installation-root activation during first-access retention');
  for (const key of ['ID', 'IPV4_ID', 'IPV6_ID', 'FIREWALL_ID', 'LOCATION', 'SERVER_TYPE']) assert.equal(environment[key], undefined, key);
  enter(p); noMachine();
  enter(desiredBase);
  assert.equal(environment.VMID, '');
  enter(base);
  assert.equal(environment.VM_ID, 'h');
  assert.equal(environment.ID, '101');
  assert.equal(environment.FIREWALL_ID, '104');
  assert.equal(environment.SERVER_TYPE, 'cpx32');
  for (const key of ['PVE_NODE', 'PVE_SSH_HOST', 'PVE_SSH_CONFIG', 'VMID']) assert.equal(environment[key], undefined, key);
  enter(proxmoxBase);
  enter(h); noMachine(); assert.equal(environment.KUBE_CONTEXT, 'retained-hetzner');
  enter(a); noMachine(); assert.equal(environment.KUBE_CONTEXT, 'external-k3s');
  const nativeFile = path.join(a, 'base/kubeconfig');
  await assert.rejects(fs.access(nativeFile), 'pre-bootstrap activation does not invent cluster access');
  assert.equal(environment.KUBECONFIG, nativeFile);
  await fs.mkdir(path.dirname(nativeFile), { recursive: true });
  const supplied = JSON.stringify({ apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'supplied', cluster: { server: 'https://supplied.example.invalid:6443' } }],
    contexts: [{ name: 'external-k3s', context: { cluster: 'supplied', user: 'supplied' } }],
    users: [{ name: 'supplied', user: { token: 'SYNTHETIC-SUPPLIED-ONLY' } }],
    'current-context': 'external-k3s' });
  await fs.writeFile(nativeFile, supplied, { mode: 0o600 });
  assert.equal(command('kubectl', ['config', 'current-context'], a).trim(), 'external-k3s');
  enter(installation);
  enter(a);
  assert.equal(environment.KUBECONFIG, nativeFile, 'resumption selects the same supplied native file');
  assert.equal(await fs.readFile(nativeFile, 'utf8'), supplied, 'activation never rewrites supplied access');
  enter(application); noMachine();
  assert.equal(environment.INSTANCE, 'restic');
  assert.equal(environment.NS, 'backup');
  assert.equal(environment.CHART, path.join(installation, 'packages/restic/0.3.0'));
  enter(installation);
  noMachine();
  assert.equal(environment.CLUSTER_ID, undefined);
  assert.equal(environment.DEPLOYMENT, undefined);
  assert.equal(environment.KUBECONFIG, '/dev/null');
  enter(temporary); assert.equal(environment.KUBECONFIG, '/prior/kubeconfig');
  const invalidMachine = path.join(a, 'base');
  await selector(invalidMachine, 'source_env ../.envrc\nload_hetzner\n');
  assert.notEqual(spawnSync('direnv', ['exec', invalidMachine, 'env'], { env: environment, encoding: 'utf8' }).status, 0);
  for (const [directory, loader] of [
    [path.join(h, 'wrong-proxmox'), 'load_proxmox'],
    [path.join(a, 'wrong-proxmox'), 'load_proxmox'],
    [path.join(p, 'wrong-hetzner'), 'load_hetzner'],
    [path.join(multi, 'base'), 'load_proxmox'],
    [path.join(multi, 'hetzner'), 'load_hetzner'],
  ]) {
    await selector(directory, `source_env ../.envrc\n${loader}\n`);
    assert.notEqual(spawnSync('direnv', ['exec', directory, 'env'], { env: environment, encoding: 'utf8' }).status, 0, directory);
  }
  const wrongCluster = path.join(h, 'applications/restic');
  await selector(wrongCluster, 'source_env ../../.envrc\nload_deployment restic\n');
  assert.notEqual(spawnSync('direnv', ['exec', wrongCluster, 'env'], { env: environment, encoding: 'utf8' }).status, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(installation, 'installation.yaml'), 'utf8')), record);
  for (const fields of [
    { profile: 'deleted-access.yaml', credential: { passEntry: 'deleted/exec' } },
    { credential: { passEntry: 'deleted/kubeconfig' } },
    { credential: { file: '/protected/deleted-kubeconfig' } },
  ]) {
    const invalid = structuredClone(record);
    Object.assign(invalid.clusters.a.kubeconfig, fields);
    await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(invalid));
    const refused = JSON.parse(command('direnv', ['exec', a, process.execPath, '-e',
      'console.log(JSON.stringify(process.env))'], a));
    assert.equal(refused.KUBE_CONTEXT, undefined, 'removed formats cannot select supplied native access');
    assert.equal(refused.PASSWORD_STORE_DIR, '/dev/null');
    assert.notEqual(refused.KUBECONFIG, nativeFile);
    assert.deepEqual(JSON.parse(await fs.readFile(refused.KUBECONFIG, 'utf8')).contexts, []);
    assert.equal(await fs.readFile(nativeFile, 'utf8'), supplied);
  }
  console.log('PASS: real direnv Hetzner/Proxmox/cluster/application transitions, desired versus observed VM IDs, external K3s, stale-field clearing, prior environment restoration, wrong-provider/multinode/cluster refusal and unchanged inventory.');
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
