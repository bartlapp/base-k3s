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
    a: { management: 'external', ownership: 'external', kubeconfig: { context: 'external-k3s' },
      observed: { api: { endpoint: 'https://supplied.example.invalid:6443' } } },
    p: { management: 'self-managed', ownership: 'managed', nodes: { p: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'retained-proxmox' } },
    desired: { management: 'self-managed', ownership: 'managed', nodes: { desired: { role: 'server' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'desired-proxmox' } },
    multi: { management: 'self-managed', ownership: 'managed', nodes: { p: { role: 'server' }, desired: { role: 'agent' } }, configuration: { distribution: 'k3s' }, kubeconfig: { context: 'multi-proxmox' } },
  },
  services: { restic: {} }, packages: { restic: { version: '0.3.0', chart: 'oci://ghcr.io/bartlapp/bartl-restic' } },
  deployments: { restic: { instance: 'restic', cluster: 'a', namespace: 'backup', release: 'backup', package: 'restic' } },
};
try {
  const providerDocumentation = await fs.readFile(new URL('../docs/hetzner.md', import.meta.url), 'utf8');
  const registration = providerDocumentation.match(/```bash\n(export PROVIDER_ENTRY=hetzner\n[\s\S]*?)\n```/)[1];
  const registrationValues = path.join(temporary, 'provider-registration.yaml');
  for (const selected of [undefined, { environment: 'ACME_HETZNER_TOKEN' }, { file: '/supplied token' }]) {
    await fs.writeFile(registrationValues, '{}');
    const suppliedEnvironment = { ...environment, VALUES: registrationValues };
    delete suppliedEnvironment.HETZNER_CREDENTIAL;
    if (selected) suppliedEnvironment.HETZNER_CREDENTIAL = JSON.stringify(selected);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', registration], {
      env: suppliedEnvironment, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const registered = JSON.parse(command('yq', ['-o=json', '.providers.hetzner.credentials', registrationValues], temporary));
    assert.deepEqual(registered, selected ?? { passEntry: 'providers/hetzner/token' },
      'registration honors an explicitly selected source instead of replacing it with the default');
  }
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
  assert.equal(JSON.parse(await fs.readFile(environment.KUBECONFIG, 'utf8'))['current-context'], '__base_access_disabled__',
    'missing native access fails closed instead of client-go localhost fallback');
  await fs.mkdir(path.dirname(nativeFile), { recursive: true });
  const supplied = JSON.stringify({ apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'supplied', cluster: { server: 'https://supplied.example.invalid:6443' } }],
    contexts: [{ name: 'external-k3s', context: { cluster: 'supplied', user: 'supplied' } }],
    users: [{ name: 'supplied', user: { token: 'SYNTHETIC-SUPPLIED-ONLY' } }],
    'current-context': 'external-k3s' });
  await fs.writeFile(nativeFile, supplied, { mode: 0o600 });
  enter(installation);
  enter(a);
  assert.equal(command('kubectl', ['config', 'current-context'], a).trim(), 'external-k3s');
  enter(installation);
  enter(a);
  assert.equal(environment.KUBECONFIG, nativeFile, 'resumption selects the same supplied native file');
  assert.equal(await fs.readFile(nativeFile, 'utf8'), supplied, 'activation never rewrites supplied access');
  for (const invalidNative of [
    { ...JSON.parse(supplied), 'current-context': '' },
    { ...JSON.parse(supplied), clusters: [{ name: 'supplied', cluster: {} }] },
    { apiVersion: 'v1', kind: 'Config' },
  ]) {
    const bytes = JSON.stringify(invalidNative);
    await fs.writeFile(nativeFile, bytes);
    const disabled = JSON.parse(command('direnv', ['exec', a, process.execPath, '-e',
      'console.log(JSON.stringify(process.env))'], a));
    assert.notEqual(disabled.KUBECONFIG, nativeFile, 'incomplete native configuration cannot enable fallback');
    const refused = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], { env: disabled, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /context.*not found.*__base_access_disabled__/);
    assert.doesNotMatch(refused.stderr, /localhost:8080|connect:|dial tcp/);
    assert.equal(await fs.readFile(nativeFile, 'utf8'), bytes, 'supplied files remain untouched even when invalid');
  }
  await fs.writeFile(nativeFile, supplied);
  const instructions = /Package instructions: https:\/\/github\.com\/bartlapp\/bartl-restic\/blob\/v0\.3\.0\/README\.md/;
  const activated = spawnSync('direnv', ['exec', application, process.execPath, '-e',
    'console.log(JSON.stringify(process.env))'], { env: environment, encoding: 'utf8' });
  assert.equal(activated.status, 0, activated.stderr);
  assert.match(activated.stderr, instructions, 'validated activation shows the recorded-version README');
  const deploymentState = JSON.parse(activated.stdout);
  assert.equal(deploymentState.KUBE_CONTEXT, 'external-k3s');
  assert.equal(deploymentState.PACKAGE_VERSION, '0.3.0');
  assert.equal(deploymentState.CHART_REF, record.packages.restic.chart);
  assert.equal(deploymentState.RELEASE, 'backup');
  assert.equal(deploymentState.INSTALL_DIR, application);
  const replacement = path.join(application, 'deployments/replacement');
  record.deployments.replacement = { ...record.deployments.restic, release: 'replacement' };
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  await selector(replacement, 'source_env ../../../../.envrc\nload_deployment replacement\n');
  const replaced = spawnSync('direnv', ['exec', replacement, process.execPath, '-e',
    'console.log(JSON.stringify(process.env))'], { env: environment, encoding: 'utf8' });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stderr, instructions);
  assert.equal(JSON.parse(replaced.stdout).INSTALL_DIR, replacement);
  assert.equal(JSON.parse(replaced.stdout).RELEASE, 'replacement');
  record.packages.restic.chart = 'oci://ghcr.io/third-party/restic';
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  const thirdParty = spawnSync('direnv', ['exec', application, 'env'], { env: environment, encoding: 'utf8' });
  assert.equal(thirdParty.status, 0, thirdParty.stderr);
  assert.match(thirdParty.stderr, /Package instructions: use the owning artifact documentation for oci:\/\/ghcr.io\/third-party\/restic version 0\.3\.0/);
  assert.doesNotMatch(thirdParty.stderr, /https:\/\/github\.com\//);
  record.packages.restic.chart = 'oci://ghcr.io/bartlapp/bartl-restic';
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  enter(application); noMachine();
  assert.equal(environment.INSTANCE, 'restic');
  assert.equal(environment.NS, 'backup');
  assert.equal(environment.CHART, path.join(installation, 'packages/restic/0.3.0'));
  enter(installation);
  noMachine();
  assert.equal(environment.CLUSTER_ID, undefined);
  assert.equal(environment.DEPLOYMENT, undefined);
  assert.equal(JSON.parse(await fs.readFile(environment.KUBECONFIG, 'utf8'))['current-context'], '__base_access_disabled__');
  enter(temporary); assert.equal(environment.KUBECONFIG, '/prior/kubeconfig');
  const invalidMachine = path.join(a, 'base');
  await selector(invalidMachine, 'source_env ../.envrc\nload_hetzner\n');
  const invalidMachineState = JSON.parse(command('direnv', ['exec', invalidMachine, process.execPath, '-e',
    'console.log(JSON.stringify(process.env))'], invalidMachine));
  assert.equal(invalidMachineState.HCLOUD_TOKEN, undefined, 'wrong provider publishes disabled provider access rather than rolling back');
  assert.equal(invalidMachineState.PROVIDER, undefined);
  for (const [directory, loader] of [
    [path.join(h, 'wrong-proxmox'), 'load_proxmox'],
    [path.join(a, 'wrong-proxmox'), 'load_proxmox'],
    [path.join(p, 'wrong-hetzner'), 'load_hetzner'],
    [path.join(multi, 'base'), 'load_proxmox'],
    [path.join(multi, 'hetzner'), 'load_hetzner'],
  ]) {
    await selector(directory, `source_env ../.envrc\n${loader}\n`);
    if (loader === 'load_hetzner') {
      const state = JSON.parse(command('direnv', ['exec', directory, process.execPath, '-e',
        'console.log(JSON.stringify(process.env))'], directory));
      assert.equal(state.HCLOUD_TOKEN, undefined, directory);
      assert.equal(state.PROVIDER, undefined, directory);
    } else {
      assert.notEqual(spawnSync('direnv', ['exec', directory, 'env'], { env: environment, encoding: 'utf8' }).status, 0, directory);
    }
  }
  const wrongCluster = path.join(h, 'applications/restic');
  await selector(wrongCluster, 'source_env ../../.envrc\nload_deployment restic\n');
  const refusedCluster = spawnSync('direnv', ['exec', wrongCluster, 'env'], { env: environment, encoding: 'utf8' });
  assert.notEqual(refusedCluster.status, 0);
  assert.doesNotMatch(refusedCluster.stderr, /Package instructions:/);
  const wrongDirectory = path.join(a, 'applications/wrong');
  await selector(wrongDirectory, 'source_env ../../.envrc\nload_deployment restic\n');
  const refusedDirectory = spawnSync('direnv', ['exec', wrongDirectory, 'env'], { env: environment, encoding: 'utf8' });
  assert.notEqual(refusedDirectory.status, 0);
  assert.doesNotMatch(refusedDirectory.stderr, /Package instructions:/);
  const version = record.packages.restic.version;
  delete record.packages.restic.version;
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  const refusedMetadata = spawnSync('direnv', ['exec', application, 'env'], { env: environment, encoding: 'utf8' });
  assert.notEqual(refusedMetadata.status, 0);
  assert.doesNotMatch(refusedMetadata.stderr, /Package instructions:/);
  record.packages.restic.version = version;
  await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(installation, 'installation.yaml'), 'utf8')), record);
  for (const fields of [
    { unexpected: true },
    { credential: { passEntry: 'clusters/a/exec' } },
    { credential: { file: '/protected/credential' } },
    { credential: { environment: 'ACCESS_CREDENTIAL' } },
  ]) {
    const invalid = structuredClone(record);
    Object.assign(invalid.clusters.a.kubeconfig, fields);
    await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(invalid));
    const refused = JSON.parse(command('direnv', ['exec', a, process.execPath, '-e',
      'console.log(JSON.stringify(process.env))'], a));
    assert.equal(refused.KUBE_CONTEXT, undefined, 'invalid access records cannot select supplied native access');
    assert.equal(refused.PASSWORD_STORE_DIR, '/dev/null');
    assert.notEqual(refused.KUBECONFIG, nativeFile);
    assert.deepEqual(JSON.parse(await fs.readFile(refused.KUBECONFIG, 'utf8')).contexts, []);
    assert.equal(await fs.readFile(nativeFile, 'utf8'), supplied);
  }
  console.log('PASS: real direnv Hetzner/Proxmox/cluster/application transitions, desired versus observed VM IDs, external K3s, stale-field clearing, prior environment restoration, wrong-provider/multinode/cluster refusal and unchanged inventory.');
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
