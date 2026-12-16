import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Exercise recipe transformations and native command arguments in temporary
// directories. SSH config parsing runs without connections; no provider,
// package installation or guest operation runs.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = fs.readFileSync(path.join(root, 'docs/proxmox.md'), 'utf8');
const blocks = [...text.matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)].map(match => match[1]);
function blockContaining(fragment) {
  const block = blocks.find(block => block.includes(fragment));
  assert.ok(block, `Missing recipe command: ${fragment}`);
  return block;
}
const definition = blockContaining('IMAGE_SELECTION=');
const recording = blockContaining('export OBSERVED');
const creation = blockContaining('qm create ');
const importing = blockContaining('import-from=');
const policy = blockContaining('ALLOWED_IPV4_CIDRS=$(yq');
const disposal = blockContaining('del(.clusters[strenv(CLUSTER_ID)], .vms[strenv(VM_ID)])');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'proxmox-recipe-'));
const installation = path.join(temporary, 'installation with spaces');
const bin = path.join(temporary, 'bin');
const values = path.join(installation, 'installation.yaml');
const uuid = 'f9c10e54-534e-4ad8-b706-8c790c24b675';
const digest = Buffer.alloc(64, 42);
const metadata = { items: [{ kind: 'Upload', metadata: { labels: {
  'upload.cloud.debian.org/image-format': 'qcow2', 'debian.org/arch': 'amd64',
  'debian.org/release': 'trixie', 'cloud.debian.org/vendor': 'genericcloud',
}, annotations: { 'cloud.debian.org/digest': `sha512:${digest.toString('base64').replace(/=+$/, '')}` } },
  data: { ref: 'trixie/20261130-2678/debian-13-genericcloud-amd64-20261130-2678.qcow2' } }] };
const env = { PATH: `${bin}:${process.env.PATH}`, HOME: temporary,
  WORK_DIR: installation, VALUES: values, BASE_REPO: root,
  CUSTOMER_ID: 'acme', INSTALLATION_ID: 'example', NEW_CLUSTER_ID: 'cluster-1', NEW_VM_ID: 'vm-1',
  CLUSTER_PROVIDER: 'proxmox', NEW_VMID: '100', VM_CORES: '4', VM_MEMORY_MIB: '10240',
  VM_DISK_GIB: '200', VM_STORAGE: 'local-zfs', VM_BRIDGE: 'vmbr0',
  VM_IPV4_CIDR: '10.10.10.10/24', VM_GATEWAY: '10.10.10.1', VM_DNS: '192.168.178.1',
  ALLOWED_IPV4_CIDRS: '["192.168.178.0/24","10.10.10.0/24"]',
  IMAGE_METADATA: JSON.stringify(metadata), VM_ID: 'vm-1', CLUSTER_ID: 'cluster-1',
  PVE_SSH_CONFIG: '/independent path/config', PVE_SSH_HOST: 'pve-example',
  LIVE_JSON: JSON.stringify({ name: 'acme-c1n1', smbios1: `uuid=${uuid}` }),
  COMMAND_LOG: path.join(temporary, 'commands.jsonl'),
};
function execute(source, args = []) {
  // Isolated fixture shells must not load global startup or replace synthetic PATH.
  return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', source, 'recipe', ...args],
    { env, cwd: installation, encoding: 'utf8' });
}
function stub(name, body) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
}
function readRecord() {
  const result = spawnSync('yq', ['-o=json', '.', values], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function commands() {
  return fs.readFileSync(env.COMMAND_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
try {
  fs.mkdirSync(installation);
  fs.mkdirSync(bin);
  fs.copyFileSync(path.join(root, 'installation.envrc'), path.join(installation, '.envrc'));
  const initial = { schemaVersion: 1, customer: 'acme', installation: 'example',
    dns: { root: 'acme.fke.systems' },
    providers: { proxmox: { type: 'proxmox', scope: { node: 'pve-example', sshHost: 'pve-example' },
      credentials: { file: '/independent path/config' } } }, services: { retained: { note: 'keep' } } };
  fs.writeFileSync(values, JSON.stringify(initial));
  // Supplied absolute configs bypass Base's generated trust defaults. Exercise every
  // documented provider SSH prefix with native parsing, without connecting.
  const providerCalls = [...text.matchAll(/\bssh [^\n]*?"\$PVE_SSH_HOST"/g)]
    .map(match => match[0]).filter(command => command.includes('"$PVE_SSH_CONFIG"'));
  assert.ok(providerCalls.length >= 30, 'cover provider registration, provisioning, maintenance and removal');
  const knownHosts = path.join(installation, 'known_hosts');
  fs.writeFileSync(knownHosts, 'retained installation trust\n');
  const originalConfig = env.PVE_SSH_CONFIG;
  for (const [file, trust] of [
    [path.join(temporary, 'independently supplied config'), '/unrelated/provider/trust'],
    [path.join(installation, 'ssh.config'), knownHosts],
  ]) {
    fs.writeFileSync(file, `Host *\n    UserKnownHostsFile "${trust}"\n    StrictHostKeyChecking no\n`);
    env.PVE_SSH_CONFIG = file;
    for (const command of providerCalls) {
      assert.ok(command.includes(String.raw`-o "UserKnownHostsFile=\"$WORK_DIR/known_hosts\""`),
        `quote the single trust filename, including spaces: ${command}`);
      const parsed = execute(command.startsWith('ssh -G ') ? command : command.replace(/^ssh /, 'ssh -G '));
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.equal(parsed.stdout.split('\n').find(line => line.startsWith('userknownhostsfile ')),
        `userknownhostsfile ${knownHosts}`, command);
      assert.equal(parsed.stdout.split('\n').find(line => line.startsWith('stricthostkeychecking ')),
        `stricthostkeychecking ${command.includes('StrictHostKeyChecking=yes') ? 'true' : 'accept-new'}`, command);
    }
  }
  env.PVE_SSH_CONFIG = originalConfig;
  assert.equal(readRecord().sshAccess, undefined, 'supplied-config operation requires no endpoint-retention ritual');
  assert.equal(fs.readFileSync(knownHosts, 'utf8'), 'retained installation trust\n');
  stub('curl', 'printf "%s\\n" "$IMAGE_METADATA"');
  stub('direnv', 'test "$1" = allow');
  // The simulated remote shell uses only fixture tools, not workstation startup.
  stub('ssh', 'while test "$#" -gt 0; do case "$1" in -F|-S|-o) shift 2;; *) shift; break;; esac; done\nexec bash --noprofile --norc -c "$*"');
  stub('pvesh', 'printf "%s\\n" "$LIVE_JSON"');
  fs.writeFileSync(path.join(bin, 'qm'), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (process.argv[2] === 'create') process.exit(Number(process.env.CREATE_STATUS || 0));\n`, { mode: 0o755 });
  stub('sha512sum', 'cat > "$COMMAND_LOG.checksum"; exit "${CHECKSUM_STATUS:-0}"');

  let result = execute(definition);
  assert.equal(result.status, 0, result.stderr);
  let record = readRecord();
  assert.deepEqual(record.services, initial.services);
  assert.deepEqual(record.providers, initial.providers);
  assert.equal(record.vms['vm-1'].configuration.name, 'acme-c1n1');
  assert.equal(record.vms['vm-1'].configuration.imageSHA512, digest.toString('hex'));
  assert.equal(record.vms['vm-1'].configuration.vmid, 100);
  assert.equal(record.vms['vm-1'].configuration.ipv4CIDR, '10.10.10.10/24');
  assert.deepEqual(record.vms['vm-1'].configuration.allowedIPv4CIDRs,
    ['192.168.178.0/24', '10.10.10.0/24']);
  assert.doesNotMatch(record.vms['vm-1'].configuration.image, /latest/);
  assert.equal(record.clusters['cluster-1'].nodes['vm-1'].role, 'server');
  env.NEW_CLUSTER_ID = 'cluster-2';
  env.NEW_VM_ID = 'vm-2';
  env.NEW_VMID = '101';
  result = execute(definition);
  assert.equal(result.status, 0, result.stderr);
  const extended = readRecord();
  assert.deepEqual(extended.vms['vm-1'], record.vms['vm-1']);
  assert.deepEqual(extended.clusters['cluster-1'], record.clusters['cluster-1']);
  assert.equal(extended.vms['vm-2'].configuration.vmid, 101);
  assert.equal(extended.vms['vm-2'].configuration.name, 'acme-c2n1');
  env.NEW_CLUSTER_ID = 'cluster-1';
  env.NEW_VM_ID = 'vm-1';
  env.NEW_VMID = '100';

  env.PVE_RUN = path.join(temporary, 'host staging');
  env.CLUSTER_WORK_DIR = path.join(installation, 'clusters/cluster-1/base');
  env.REQUESTED_VMID = '100';
  Object.assign(env, {PVE_NODE:'pve-example', VM_NAME:record.vms['vm-1'].configuration.name,
    CORES:'4', MEMORY:'10240', DISK:'200', STORAGE:'local-zfs', BRIDGE:'vmbr0',
    IP_CIDR:'10.10.10.10/24', GATEWAY:'10.10.10.1', DNS:'192.168.178.1'});
  fs.mkdirSync(env.PVE_RUN);
  result = execute(creation);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands(), [['create', '100', '--name', 'acme-c1n1', '--ostype', 'l26',
    '--cpu', 'host', '--cores', '4', '--memory', '10240', '--balloon', '0', '--net0',
    'virtio,bridge=vmbr0', '--scsihw', 'virtio-scsi-pci', '--serial0', 'socket', '--vga', 'serial0', '--onboot', '0']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.PVE_RUN, 'created.json'), 'utf8')),
    JSON.parse(env.LIVE_JSON));
  const createdResult = fs.readFileSync(path.join(env.PVE_RUN, 'created.json'), 'utf8');
  env.CREATE_STATUS = '1';
  result = execute(creation);
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(env.PVE_RUN, 'created.json'), 'utf8'), createdResult,
    'A refused native create must not replace the retained creation result');
  env.CREATE_STATUS = '0';
  result = execute(recording);
  assert.equal(result.status, 0, result.stderr);
  record = readRecord();
  assert.deepEqual(record.vms['vm-1'].observed,
    { vmid: 100, name: 'acme-c1n1', smbiosUUID: uuid });

  fs.unlinkSync(env.COMMAND_LOG);
  const config = record.vms['vm-1'].configuration;
  env.IMAGE_SHA512 = config.imageSHA512;
  env.IMAGE_FILE = `/var/lib/vz/template/iso/bartl-base/${path.basename(config.image)}`;
  result = execute(importing);
  assert.equal(result.status, 0, result.stderr);
  const imageFile = env.IMAGE_FILE;
  assert.equal(fs.readFileSync(`${env.COMMAND_LOG}.checksum`, 'utf8'), `${digest.toString('hex')}  ${imageFile}\n`);
  assert.deepEqual(commands(), [
    ['set', '100', '--scsi0', `local-zfs:0,import-from=${imageFile},discard=on`],
    ['disk', 'resize', '100', 'scsi0', '200G'],
    ['set', '100', '--ide2', 'local-zfs:cloudinit', '--boot', 'order=scsi0', '--ciuser', 'debian',
      '--sshkeys', `${env.PVE_RUN}/administrator.pub`, '--ipconfig0', 'ip=10.10.10.10/24,gw=10.10.10.1', '--nameserver', '192.168.178.1'],
    ['cloudinit', 'dump', '100', 'network'], ['config', '100'],
  ]);
  fs.unlinkSync(env.COMMAND_LOG);
  result = execute(blockContaining('qm start '));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands(), [['start', '100']]);
  fs.unlinkSync(env.COMMAND_LOG);
  env.CHECKSUM_STATUS = '1';
  result = execute(importing);
  assert.notEqual(result.status, 0, 'A failed image checksum must stop disk import');
  assert.equal(fs.existsSync(env.COMMAND_LOG), false);

  // The host commands are still stubbed: exercise the documented onboot update
  // and native readback, not a test-owned management implementation.
  result = execute(blockContaining('--onboot 1'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(commands(), [['set', '100', '--onboot', '1'], ['config', '100']]);

  // Render the actual guest table with the record-derived CIDRs, without writing
  // /etc or running nft/systemd. The own-table hook and verdicts are the behavior.
  const template = policy.match(/<<EOF\n([\s\S]*?)^EOF$/m);
  assert.ok(template);
  result = execute(`${policy.slice(0, policy.indexOf('UPLINK='))}UPLINK=ens18\ncat <<EOF\n${template[1]}EOF\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `add table inet bartl_base\nflush table inet bartl_base\ntable inet bartl_base {\n  counter denied_uplink {}\n  chain ingress {\n    type filter hook prerouting priority mangle; policy accept;\n    iifname "ens18" ct state established,related accept\n    iifname "ens18" ip saddr {192.168.178.0/24,10.10.10.0/24} accept\n    iifname "ens18" counter name denied_uplink drop\n  }\n}\n`);

  // Human inspection sees the actual identity; sudo/HTTPS failures stay visible
  // at their native command boundaries rather than being hidden by later output.
  stub('cat', 'if [ "$1" = /etc/os-release ]; then printf "PRETTY_NAME=%s\\n" "${OS_NAME:-Debian 13}"; else exec /bin/cat "$@"; fi');
  stub('uname', 'printf "x86_64\\n"');
  stub('sudo', 'test "$*" = "-n id -u"; test "${SUDO_STATUS:-0}" = 0; printf "0\\n"');
  stub('hostname', 'test "$*" = "-s"; printf "%s\\n" "$VM_NAME"');
  const identity = blockContaining('cat /etc/os-release; uname -m');
  result = execute(identity);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Debian 13\nx86_64\n0\n/);
  env.OS_NAME = 'Different Linux';
  result = execute(identity);
  assert.match(result.stdout, /Different Linux/);
  env.SUDO_STATUS = '1';
  assert.notEqual(execute(identity).status, 0, 'Failed sudo must reach the operator');
  stub('getent', 'printf "192.0.2.1 deb.debian.org\\n"');
  stub('curl', 'printf "HTTP/2 200\\n"; exit "${CURL_STATUS:-0}"');
  const egress = blockContaining("'getent ahostsv4 deb.debian.org'");
  assert.equal(execute(egress).status, 0);
  env.CURL_STATUS = '22';
  assert.notEqual(execute(egress).status, 0, 'Failed HTTPS must not be masked by a later command');

  record.vms['vm-2'] = { ownership: 'external' };
  record.clusters['cluster-2'] = { ownership: 'external' };
  record.deployments = { retired: { cluster: 'cluster-1' }, kept: { cluster: 'cluster-2' } };
  record.operations = { deployments: { retired: { note: 'remove' }, kept: { note: 'keep' } },
    recovery: { points: { service: { old: { deployment: 'retired' }, current: { deployment: 'kept' } } } } };
  fs.writeFileSync(values, JSON.stringify(record));
  result = execute(disposal);
  assert.equal(result.status, 0, result.stderr);
  const disposed = readRecord();
  assert.equal(disposed.vms['vm-1'], undefined);
  assert.equal(disposed.clusters['cluster-1'], undefined);
  assert.deepEqual(disposed.providers, initial.providers);
  assert.deepEqual(disposed.services, initial.services);
  assert.deepEqual(disposed.vms['vm-2'], record.vms['vm-2']);
  assert.deepEqual(disposed.deployments, { kept: record.deployments.kept });
  assert.deepEqual(disposed.operations, { deployments: { kept: { note: 'keep' } },
    recovery: { points: { service: { current: { deployment: 'kept' } } } } });
  console.log('PASS: image/record transformations, retained VM identity, native creation/import arguments, checksum failure, guest admission rendering and scoped record disposal; no infrastructure calls.');
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
