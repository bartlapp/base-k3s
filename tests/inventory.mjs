// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Native public transformations only: no service, pass store or real identity.
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'base-inventory-')));
const values = join(temporary, 'installation.yaml');
const base = join(temporary, 'base');
mkdirSync(base);
const docs = readFileSync(new URL('../docs/k3s.md', import.meta.url), 'utf8');
const section = docs.split('### Derive retained issuer and storage inputs\n')[1].split('\n## ')[0];
const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
const env = { ...process.env, VALUES: values, CLUSTER_ID: 'cluster-1', KUBE_CONTEXT: 'fixture', CLUSTER_WORK_DIR: base };
const run = script => spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { env, encoding: 'utf8' });
const yaml = file => {
  const result = spawnSync('yq', ['-o=json', '.', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
try {
  for (const provider of ['desec', 'united-domains']) {
    const record = { tls: { 'cluster-1': { cluster: 'cluster-1',
      issuer: { name: 'issuer', server: 'https://acme.example/directory', email: 'admin@example.org', accountSecret: 'account', dnsZones: ['example.org'] },
      webhook: { provider, release: 'webhook', namespace: 'cert-manager', chart: 'chart', version: '1.0.0',
        groupName: 'acme.example.org', solverName: 'solver', credentialSecret: 'dns-token',
        credentialKeys: provider === 'desec' ? { token: 'token' } : { publicKey: 'prefix', secretKey: 'secret' },
        ...(provider === 'united-domains' ? { apiUrl: 'https://dns.example/api', zoneName: 'example.org', repository: 'https://charts.example', imageTag: '1.0.0@sha256:abc' } : {}) } } },
      storage: { 'forgejo-state': { deployment: 'app', name: 'state', size: '20Gi', accessModes: ['ReadWriteOnce'], storageClass: 'local-path', volumeMode: 'Filesystem' } },
      deployments: { app: { cluster: 'cluster-1', namespace: 'application' } } };
    writeFileSync(values, JSON.stringify(record));
    const issuer = run(blocks[0]);
    assert.equal(issuer.status, 0, issuer.stderr);
    const native = yaml(join(base, 'dns01-issuer.yaml'));
    assert.equal(native.spec.acme.server, record.tls['cluster-1'].issuer.server);
    assert.equal(native.spec.acme.email, 'admin@example.org');
    const config = native.spec.acme.solvers[0].dns01.webhook.config;
    assert.deepEqual(provider === 'desec' ? config.apiKeySecretRef : config.secretKeySecretRef,
      { name: 'dns-token', key: provider === 'desec' ? 'token' : 'secret' });
    const webhook = run(`helm() { printf '%s\\n' "$@" > "$CLUSTER_WORK_DIR/helm-args"; }\nexport TLS_SELECTION=cluster-1\n${blocks[1]}\n${blocks[2]}`);
    assert.equal(webhook.status, 0, webhook.stderr);
    assert.match(readFileSync(join(base, 'helm-args'), 'utf8'), /install\nwebhook\nchart\n/);
    const generated = yaml(join(base, 'dns01-webhook.values.yaml'));
    assert.deepEqual(generated, provider === 'desec' ? {} : { image: { tag: '1.0.0@sha256:abc' } });
    const storage = run(blocks[4]);
    assert.equal(storage.status, 0, storage.stderr);
    const pvc = yaml(join(base, 'forgejo-state.pvc.yaml'));
    assert.deepEqual(pvc.metadata, { name: 'state', namespace: 'application' });
    assert.equal(pvc.spec.resources.requests.storage, '20Gi');
    assert.equal(pvc.spec.storageClassName, 'local-path');
    delete record.storage['forgejo-state'];
    writeFileSync(values, JSON.stringify(record));
    assert.notEqual(run(blocks[4]).status, 0, 'missing claim must stop reconstruction');
    delete record.tls['cluster-1'];
    writeFileSync(values, JSON.stringify(record));
    assert.notEqual(run(blocks[0]).status, 0, 'missing issuer must stop reconstruction');
  }
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const selectorSection = readme.split('## Reconstruct working selectors\n')[1].split('\n## ')[0];
  const selectors = [...selectorSection.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
  writeFileSync(values, JSON.stringify({
    customer: 'sample', installation: 'sample', dns: { root: 'example.invalid' },
    providers: { pve: { type: 'proxmox', scope: { node: 'fixture', sshHost: 'pve-fixture' }, credentials: { file: 'proxmox-admin.config' } } },
    vms: { node: { provider: 'pve', configuration: { name: 'retained-name' } } },
    clusters: { 'cluster-1': { management: 'self-managed', nodes: { node: { role: 'server' } }, kubeconfig: { context: 'fixture-context' } } },
    deployments: { forgejo: { cluster: 'cluster-1', instance: 'forgejo', namespace: 'git', release: 'forgejo', package: 'forgejo' },
      replacement: { cluster: 'cluster-1', instance: 'forgejo', namespace: 'replacement', release: 'replacement', package: 'forgejo' } },
    packages: { forgejo: { version: '1.0.0', chart: 'oci://example.invalid/forgejo' } },
  }));
  env.WORK_DIR = temporary;
  for (const key of Object.keys(env)) if (key.startsWith('DIRENV_')) delete env[key];
  delete env.BARTL_SHELL_SESSION;
  env.DIRENV_CONFIG = join(temporary, 'direnv-config');
  env.XDG_DATA_HOME = join(temporary, 'data');
  writeFileSync(join(temporary, '.envrc'), readFileSync(new URL('../installation.envrc', import.meta.url)));
  const preparation = run(selectors.join('\n'));
  assert.equal(preparation.status, 0, preparation.stderr);
  const replacement = run(`CLUSTER_DIRECTORY=\"$WORK_DIR/clusters/cluster-1\"; export CLUSTER_ID=cluster-1\n${selectors[2].replace('export DEPLOYMENT=forgejo', 'export DEPLOYMENT=replacement')}`);
  assert.equal(replacement.status, 0, replacement.stderr);
  for (const [directory, expected] of [['clusters/cluster-1/applications/forgejo', 'forgejo|git'],
    ['clusters/cluster-1/applications/forgejo/deployments/replacement', 'replacement|replacement']]) {
    const active = run(`direnv exec \"$WORK_DIR/${directory}\" bash -c 'printf \"%s|%s\" \"$DEPLOYMENT\" \"$NS\"'`);
    assert.equal(active.status, 0, active.stderr);
    assert.equal(active.stdout, expected);
  }
  assert.notEqual(run(selectors[0]).status, 0, 'selector reconstruction preserves existing selectors');
  // Execute the fresh public SSH producer, not a reconstruction from old files.
  const guestSection = readme.split('### Retain verified guest SSH inputs\n')[1].split('\n## ')[0];
  const guestProducer = [...guestSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
  env.VM_ID = 'node';
  env.HOST = '192.0.2.10';
  env.SSH_USER = 'debian';
  env.SSH_PUBLIC_KEY_FILE = join(temporary, 'approved.pub');
  env.SSH_IDENTITY_FILE = join(temporary, 'approved-private-key');
  env.SSH_KNOWN_HOSTS_FILE = join(temporary, 'verified-hosts');
  writeFileSync(env.SSH_PUBLIC_KEY_FILE, 'ssh-ed25519 AAAA fixture\n');
  writeFileSync(env.SSH_IDENTITY_FILE, 'synthetic unused fixture\n');
  writeFileSync(env.SSH_KNOWN_HOSTS_FILE, '192.0.2.10 ssh-ed25519 AAAA fixture\n');
  const retainedGuest = run(`direnv() { :; }\n${guestProducer}`);
  assert.equal(retainedGuest.status, 0, retainedGuest.stderr);
  let retained = yaml(values);
  assert.equal(retained.sshAccess.identities.administrator.privateKeyFile, env.SSH_IDENTITY_FILE);
  assert.deepEqual(retained.sshAccess.endpoints.node.aliases, ['cluster-1-node1', 'c1n1']);
  assert.deepEqual(retained.sshAccess.endpoints.node.hostKeys, ['ssh-ed25519 AAAA']);
  assert.notEqual(run(`direnv() { :; }\n${guestProducer}`).status, 0, 'existing guest binding is not overwritten');

  const proxmox = readFileSync(new URL('../docs/proxmox.md', import.meta.url), 'utf8');
  const providerSection = proxmox.split('### Retain provider SSH inputs\n')[1].split('\n## ')[0];
  const providerProducer = [...providerSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1]
    .replace('export PVE_PUBLIC_KEY_FILE="$HOME/.ssh/proxmox-admin.pub"', 'export PVE_PUBLIC_KEY_FILE="$SSH_PUBLIC_KEY_FILE"')
    .replace('export PVE_KNOWN_HOSTS_FILE="$HOME/.ssh/known_hosts"', 'export PVE_KNOWN_HOSTS_FILE="$SSH_KNOWN_HOSTS_FILE"');
  env.PVE_SSH_CONFIG = join(temporary, 'supplied-proxmox.config');
  env.PVE_SSH_HOST = 'root@pve.example.invalid';
  env.PROVIDER_ENTRY = 'pve';
  writeFileSync(env.PVE_SSH_CONFIG, 'Host pve.example.invalid\n  HostName pve.example.invalid\n  User root\n');
  writeFileSync(env.SSH_KNOWN_HOSTS_FILE, 'pve.example.invalid ssh-ed25519 AAAA fixture\n');
  retained.providers.pve.credentials.file = env.PVE_SSH_CONFIG;
  retained.providers.pve.scope.sshHost = env.PVE_SSH_HOST;
  writeFileSync(values, JSON.stringify(retained));
  delete env.PVE_SSH_CONFIG;
  delete env.PVE_SSH_HOST; // Root reload has cleared transient provider metadata.
  const retainedProvider = run(`direnv() { :; }\n${providerProducer}`);
  assert.equal(retainedProvider.status, 0, retainedProvider.stderr);
  retained = yaml(values);
  assert.deepEqual(retained.sshAccess.endpoints['proxmox-administration'].aliases, ['proxmox-administration']);
  assert.equal(retained.providers.pve.scope.sshHost, 'proxmox-administration');
  assert.equal(retained.sshAccess.endpoints['proxmox-administration'].user, 'root');
  assert.equal(retained.providers.pve.credentials.file, 'proxmox-admin.config');

  // Synthetic pass is a native-call fixture; no encryption, identity or real store.
  const dnsSection = docs.split('### Retain the supplied DNS credential\n')[1].split('\n### ')[0];
  const dnsBlocks = [...dnsSection.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
  const store = join(temporary, 'protected-store');
  mkdirSync(store);
  env.PASSWORD_STORE_DIR = store;
  env.UNITED_DOMAINS_DNS = 'synthetic.prefix-secret';
  env.DESEC_TOKEN = 'synthetic-provider-token';
  retained.credentials = { passStore: 'protected-store' };
  // WORK_DIR is the sibling installation path for this isolated retention fixture.
  env.WORK_DIR = join(temporary, 'installation');
  writeFileSync(values, JSON.stringify(retained));
  const mockPass = `pass() {
    case "$1" in
      show) cat "$PASSWORD_STORE_DIR/$2.gpg" ;;
      insert) mkdir -p "$(dirname "$PASSWORD_STORE_DIR/$3.gpg")"; cat > "$PASSWORD_STORE_DIR/$3.gpg" ;;
      *) return 1 ;;
    esac
  }\n`;
  const retainedDNS = run(mockPass + dnsBlocks[1] + dnsBlocks[2]);
  assert.equal(retainedDNS.status, 0, retainedDNS.stderr);
  retained = yaml(values);
  assert.deepEqual(retained.protectedInputs['cluster-1-dns-api'].destination, { environment: 'UNITED_DOMAINS_DNS' });
  assert.equal(readFileSync(join(store, 'clusters/cluster-1/dns-api.gpg'), 'utf8'), env.UNITED_DOMAINS_DNS);
  const retryDNS = run(mockPass + 'export DNS_INPUT_ID=cluster-1-dns-api DNS_CREDENTIAL_ENVIRONMENT=UNITED_DOMAINS_DNS\n' + dnsBlocks[2]);
  assert.equal(retryDNS.status, 0, retryDNS.stderr);
  env.UNITED_DOMAINS_DNS = 'different-synthetic-value';
  assert.notEqual(run(mockPass + 'export DNS_INPUT_ID=cluster-1-dns-api DNS_CREDENTIAL_ENVIRONMENT=UNITED_DOMAINS_DNS\n' + dnsBlocks[2]).status, 0,
    'different source cannot overwrite retained credential');
  retained.providers.desec = { type: 'desec', scope: { domain: 'example.invalid' }, credentials: { passEntry: 'providers/desec-token' } };
  writeFileSync(values, JSON.stringify(retained));
  mkdirSync(join(store, 'providers'));
  writeFileSync(join(store, 'providers/desec-token.gpg'), env.DESEC_TOKEN);
  const canonicalDNS = run(mockPass + dnsBlocks[0]);
  assert.equal(canonicalDNS.status, 0, canonicalDNS.stderr);
  assert.deepEqual(yaml(values).protectedInputs, retained.protectedInputs, 'canonical provider token needs no duplicate input binding');
  const firstAccessSection = readme.split('### Retain first or existing native access\n')[1].split('\n### ')[0];
  const firstAccessProducer = [...firstAccessSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
  env.CLUSTER_WORK_DIR = base;
  retained.clusters['cluster-1'].kubeconfig.credential = { file: '/independently-retained/legacy-kubeconfig' };
  retained.clusters['cluster-1'].observed = { api: { endpoint: 'https://192.0.2.10:6443' } };
  env.SYNTHETIC_KUBECONFIG = JSON.stringify({ clusters: [{ cluster: { server: 'https://192.0.2.10:6443', 'certificate-authority-data': 'Zml4dHVyZQ==' } }],
    contexts: [{ context: { namespace: 'fixture' } }], users: [{ user: { token: 'synthetic-first-access-token' } }] });
  writeFileSync(values, JSON.stringify(retained));
  const firstAccessResult = run(mockPass + 'kubectl() { printf %s "$SYNTHETIC_KUBECONFIG"; }\ndirenv() { :; }\n' + firstAccessProducer);
  assert.equal(firstAccessResult.status, 0, firstAccessResult.stderr);
  const accessRecord = yaml(values).clusters['cluster-1'].kubeconfig;
  assert.deepEqual(accessRecord.credential, { passEntry: 'clusters/cluster-1/exec-credential' },
    'inline access replaces the old reference rather than making an invalid mixed credentialRef');
  assert.deepEqual(accessRecord.access, { certificateAuthorityData: 'Zml4dHVyZQ==', interactiveMode: 'Never', namespace: 'fixture' });
  assert.equal(JSON.parse(readFileSync(join(store, 'clusters/cluster-1/exec-credential.gpg'), 'utf8')).status.token, 'synthetic-first-access-token');
  const projectionRoot = join(temporary, 'public-projection');
  mkdirSync(projectionRoot);
  mkdirSync(join(projectionRoot, '.git'));
  env.WORK_DIR = projectionRoot;
  env.VALUES = join(projectionRoot, 'installation.yaml');
  writeFileSync(join(projectionRoot, '.envrc'), 'preserve executable selector\n');
  writeFileSync(join(projectionRoot, '.git/config'), 'preserve Git configuration\n');
  for (const file of ['.gitignore', 'README.md', 'AGENTS.md']) writeFileSync(join(projectionRoot, file), 'preserve retained control/documentation\n');
  const publicRecord = { sshAccess: {
    identities: { admin: { publicKey: 'ssh-ed25519 AAAA fixture', publicKeyFile: 'identity.pub' } },
    endpoints: { guest: { owner: { kind: 'vm', id: 'guest' }, aliases: ['c1n1'], host: '192.0.2.10',
      user: 'debian', identity: 'admin', hostKeys: ['ssh-ed25519 AAAA fixture'],
      configFile: 'guest/ssh.config', knownHostsFile: 'guest/known_hosts' } } } };
  const loader = readFileSync(new URL('../installation.envrc', import.meta.url), 'utf8');
  const projections = loader.slice(loader.indexOf('base_public_paths()'), loader.indexOf('# A failing .envrc'));
  const refresh = `${projections}\nbase_public_paths && base_public_ssh && base_public_trust`;
  writeFileSync(env.VALUES, JSON.stringify(publicRecord));
  const validProjection = run(refresh);
  assert.equal(validProjection.status, 0, validProjection.stderr);
  assert.match(readFileSync(join(projectionRoot, 'guest/ssh.config'), 'utf8'), /HostKeyAlgorithms ssh-ed25519/);
  const protectedFiles = ['.envrc', '.gitignore', 'README.md', 'AGENTS.md', '.git/config', 'identity.pub', 'ssh.config', 'guest/ssh.config', 'guest/known_hosts'];
  const snapshots = new Map(protectedFiles.map(file => [file, readFileSync(join(projectionRoot, file), 'utf8')]));
  const badDestinations = [
    ...['.envrc', 'installation.yaml', '.git/config', 'nested/.envrc', 'ssh.config', '.gitignore', 'README.md', 'AGENTS.md',
      'INSTALLATION.YAML', '.ENVRC', '.GIT/config', '.GITIGNORE', 'readme.MD', 'agents.MD', 'SSH.CONFIG'].map(path =>
      [path, record => { record.sshAccess.identities.admin.publicKeyFile = path; }]),
    ['duplicate', record => { record.sshAccess.identities.admin.publicKeyFile = 'guest/known_hosts'; }],
    ['ancestor', record => { record.sshAccess.identities.admin.publicKeyFile = 'guest'; }],
    ['casefold duplicate', record => { record.sshAccess.identities.admin.publicKeyFile = 'GUEST/KNOWN_HOSTS'; }],
    ['casefold ancestor', record => { record.sshAccess.identities.admin.publicKeyFile = 'GUEST'; }],
    ['trust/root config', record => { record.certificateAuthorities = { ca: { certificates: 'unused', files: ['ssh.config'] } }; }],
    ['trust/endpoint config', record => { record.certificateAuthorities = { ca: { certificates: 'unused', files: ['guest/ssh.config'] } }; }],
    ['service/guest trust', record => { record.serviceAccess = { app: { ssh: { knownHostsFile: 'guest/known_hosts' } } }; }],
    ['protected input', record => { record.protectedInputs = { input: { destination: { file: 'identity.pub' } } }; }],
    ['private identity', record => { record.sshAccess.identities.admin.privateKeyFile = join(projectionRoot, 'identity.pub'); }],
    ['legacy public profile', record => { record.clusters = { legacy: { kubeconfig: { profile: 'identity.pub' } } }; }],
  ];
  for (const [label, change] of badDestinations) {
    const candidate = structuredClone(publicRecord);
    change(candidate);
    const source = JSON.stringify(candidate);
    writeFileSync(env.VALUES, source);
    assert.notEqual(run(refresh).status, 0, `${label}: invalid destinations must stop projection`);
    assert.equal(readFileSync(env.VALUES, 'utf8'), source, `${label}: inventory is unchanged`);
    for (const [file, bytes] of snapshots) assert.equal(readFileSync(join(projectionRoot, file), 'utf8'), bytes, `${label}: no partial write to ${file}`);
  }
  symlinkSync(join(projectionRoot, '.git'), join(projectionRoot, 'linked'));
  const linked = structuredClone(publicRecord);
  linked.sshAccess.identities.admin.publicKeyFile = 'linked/config';
  writeFileSync(env.VALUES, JSON.stringify(linked));
  assert.notEqual(run(refresh).status, 0, 'symlink components fail before any projection writes');
  for (const [file, bytes] of snapshots) assert.equal(readFileSync(join(projectionRoot, file), 'utf8'), bytes);
  const rsa = structuredClone(publicRecord);
  rsa.sshAccess.endpoints.guest.hostKeys = ['ssh-rsa AAAA fixture'];
  writeFileSync(env.VALUES, JSON.stringify(rsa));
  const rsaProjection = run(refresh);
  assert.equal(rsaProjection.status, 0, rsaProjection.stderr);
  const rsaConfig = readFileSync(join(projectionRoot, 'guest/ssh.config'), 'utf8');
  assert.match(rsaConfig, /HostKeyAlgorithms rsa-sha2-512,rsa-sha2-256/);
  assert.doesNotMatch(rsaConfig, /HostKeyAlgorithms[^\n]*ssh-rsa/, 'RSA host-key format never enables SHA1 signatures');
  console.log('PASS: typed inventory derives native DNS01 issuer/webhook and PVC inputs; missing selections stop reconstruction.');
} finally { rmSync(temporary, { recursive: true, force: true }); }
