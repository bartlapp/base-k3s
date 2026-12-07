import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Execute the documented local transformations with native tools and isolated
// provider/download stubs. This does not qualify Proxmox or a live VM.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = fs.readFileSync(path.join(root, 'docs/proxmox.md'), 'utf8');
const blocks = [...text.matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)].map(match => match[1]);
const definition = blocks.find(block => block.startsWith('IMAGE_SELECTION='));
const resumed = blocks.find(block => block.includes('qm status'));
const autostart = blocks.find(block => block.includes("--onboot 1"));
assert.ok(definition && resumed && autostart, 'Expected executable recipe blocks');
assert.match(resumed, /^set -euo pipefail\n/);
assert.match(autostart, /^set -euo pipefail\n/);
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
  IMAGE_METADATA: JSON.stringify(metadata), VMID: '100', VM_ID: 'vm-1', PVE_NODE: 'pve-example',
  PVE_SSH_CONFIG: '/independent path/config', PVE_SSH_HOST: 'pve-example',
  LIVE_JSON: JSON.stringify({ smbios1: `uuid=${uuid}`, onboot: 1 }), FOLLOWUP: path.join(temporary, 'followup'),
};
function execute(block) {
  return spawnSync('bash', ['-c', block], { env, cwd: installation, encoding: 'utf8' });
}
function stub(name, body) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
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
  stub('curl', 'printf "%s\\n" "$IMAGE_METADATA"');
  stub('direnv', 'case "$1" in allow) ;; export) test "$2" = bash;; *) exit 1;; esac');
  stub('ssh', 'case "$*" in *pvesh*) test "${API_FAIL:-0}" = 0; printf "%s\\n" "$LIVE_JSON";; *) printf "continued\\n" >> "$FOLLOWUP";; esac');
  let result = execute(`set -euo pipefail\n${definition}`);
  assert.equal(result.status, 0, result.stderr);
  const json = spawnSync('yq', ['-o=json', '.', values], { env, encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  const record = JSON.parse(json.stdout);
  assert.deepEqual(record.services, initial.services);
  assert.deepEqual(record.providers, initial.providers);
  assert.equal(record.vms['vm-1'].configuration.imageSHA512, digest.toString('hex'));
  assert.equal(record.vms['vm-1'].configuration.vmid, 100);
  assert.equal(record.vms['vm-1'].configuration.ipv4CIDR, '10.10.10.10/24');
  assert.deepEqual(record.vms['vm-1'].configuration.allowedIPv4CIDRs,
    ['192.168.178.0/24', '10.10.10.0/24']);
  assert.doesNotMatch(record.vms['vm-1'].configuration.image, /latest/);
  assert.equal(record.clusters['cluster-1'].nodes['vm-1'].role, 'server');
  const retained = fs.readFileSync(values, 'utf8');
  result = execute(`set -euo pipefail\n${definition}`);
  assert.notEqual(result.status, 0, 'Existing VM/cluster entries must not be overwritten');
  assert.equal(fs.readFileSync(values, 'utf8'), retained);
  record.vms['vm-1'].observed = { vmid: 100, smbiosUUID: uuid };
  fs.writeFileSync(values, JSON.stringify(record));
  for (const [name, block] of [['resume', resumed], ['automatic startup', autostart]]) {
    env.API_FAIL = '0';
    env.LIVE_JSON = JSON.stringify({ smbios1: `uuid=${uuid}`, onboot: 1 });
    result = execute(block);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(fs.readFileSync(env.FOLLOWUP, 'utf8'), 'continued\n');
    fs.unlinkSync(env.FOLLOWUP);
    env.LIVE_JSON = JSON.stringify({ smbios1: 'uuid=11111111-1111-4111-8111-111111111111', onboot: 1 });
    result = execute(block);
    assert.notEqual(result.status, 0, `${name}: reused VMID must fail closed on UUID mismatch`);
    assert.equal(fs.existsSync(env.FOLLOWUP), false);
    env.LIVE_JSON = JSON.stringify({ smbios1: `uuid=${uuid}`, onboot: 1 });
    env.API_FAIL = '1';
    result = execute(block);
    assert.notEqual(result.status, 0, `${name}: unavailable provider must stop the procedure`);
    assert.equal(fs.existsSync(env.FOLLOWUP), false);
  }
  env.API_FAIL = '0';
  env.LIVE_JSON = JSON.stringify({ smbios1: `uuid=${uuid}`, onboot: 0 });
  result = execute(autostart);
  assert.notEqual(result.status, 0, 'Automatic startup requires confirmed native onboot=1');
  console.log('PASS: documented image selection/record creation, preserved entries, duplicate refusal, resume/autostart UUID and provider-error refusals, and autostart readback; no live provider calls.');
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
