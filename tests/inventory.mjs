// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  for (const provider of ['hostingde']) {
    const record = { tls: { 'cluster-1': { cluster: 'cluster-1',
      issuer: { name: 'issuer', server: 'https://acme.example/directory', email: 'admin@example.org', accountSecret: 'account', dnsZones: ['example.org'] },
      webhook: { provider, release: 'webhook', namespace: 'cert-manager', chart: 'cert-manager-lego-webhook', version: '1.6.2',
        groupName: 'lego.dns-solver', solverName: 'lego-solver', credentialSecret: 'dns-token',
        credentialKeys: { apiKey: 'HOSTINGDE_API_KEY' },
        repository: 'https://yxwuxuanl.github.io/cert-manager-lego-webhook/' } } },
      storage: { 'forgejo-state': { deployment: 'app', name: 'state', size: '20Gi', accessModes: ['ReadWriteOnce'], storageClass: 'local-path', volumeMode: 'Filesystem' } },
      deployments: { app: { cluster: 'cluster-1', namespace: 'application' } } };
    writeFileSync(values, JSON.stringify(record));
    const issuer = run(blocks[0]);
    assert.equal(issuer.status, 0, issuer.stderr);
    const native = yaml(join(base, 'dns01-issuer.yaml'));
    assert.equal(native.spec.acme.server, record.tls['cluster-1'].issuer.server);
    assert.equal(native.spec.acme.email, 'admin@example.org');
    const config = native.spec.acme.solvers[0].dns01.webhook.config;
    assert.deepEqual(config, { provider: 'hostingde', envFrom: { secret: { name: 'dns-token', namespace: 'cert-manager' } } });
    assert.equal(native.spec.acme.privateKeySecretRef.name, 'account');
    assert.deepEqual(native.spec.acme.solvers[0].selector, { dnsZones: ['example.org'] });
    assert.equal(native.spec.acme.solvers[0].dns01.webhook.groupName, 'lego.dns-solver');
    assert.equal(native.spec.acme.solvers[0].dns01.webhook.solverName, 'lego-solver');
    const stock = new URL('./fixtures/lego-webhook-1.6.2.stock.yaml', import.meta.url).pathname;
    env.STOCK_FIXTURE = stock;
    const webhook = run(`helm() { printf '%s\\n' "$@" > "$CLUSTER_WORK_DIR/helm-args"; cat "$STOCK_FIXTURE"; }\nexport TLS_SELECTION=cluster-1\n${blocks[1]}\n${blocks[2]}`);
    assert.equal(webhook.status, 0, webhook.stderr);
    assert.match(readFileSync(join(base, 'helm-args'), 'utf8'), /template\nwebhook\ncert-manager-lego-webhook\n/);
    assert.deepEqual(yaml(join(base, 'dns01-webhook.values.yaml')), { groupName: 'lego.dns-solver' });
    const manifest = spawnSync('yq', ['ea', '-o=json', '-I=0', '[.]', join(base, 'dns01-webhook.yaml')], { encoding: 'utf8' });
    assert.equal(manifest.status, 0, manifest.stderr);
    const objects = JSON.parse(manifest.stdout);
    const object = (kind, name) => {
      const matches = objects.filter(o => o.kind === kind && o.metadata.name === name);
      assert.equal(matches.length, 1, `${kind}/${name}`);
      return matches[0];
    };
    assert.deepEqual(object('ClusterRole', 'webhook').rules, [
      { apiGroups: ['authorization.k8s.io'], resources: ['subjectaccessreviews'], verbs: ['create'] },
      { apiGroups: ['acme.cert-manager.io'], resources: ['challenges'], verbs: ['list', 'watch'] },
      { apiGroups: ['cert-manager.io'], resources: ['clusterissuers'], resourceNames: ['issuer'], verbs: ['get'] },
    ]);
    assert.deepEqual(object('Role', 'webhook-runtime').rules, [
      { apiGroups: [''], resources: ['secrets'], resourceNames: ['dns-token', 'account'], verbs: ['get'] },
    ]);
    assert.equal(object('Role', 'webhook-runtime').metadata.namespace, 'cert-manager');
    assert.deepEqual(object('Role', 'webhook-authentication').rules, [
      { apiGroups: [''], resources: ['configmaps'], resourceNames: ['extension-apiserver-authentication'], verbs: ['get', 'list', 'watch'] },
    ]);
    assert.equal(object('Role', 'webhook-authentication').metadata.namespace, 'kube-system');
    for (const suffix of ['runtime', 'authentication']) {
      const binding = object('RoleBinding', `webhook-${suffix}`);
      assert.equal(binding.metadata.namespace, suffix === 'runtime' ? 'cert-manager' : 'kube-system');
      assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'webhook', namespace: 'cert-manager' }]);
      assert.deepEqual(binding.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: `webhook-${suffix}` });
    }
    assert.equal(object('Deployment', 'webhook').spec.template.spec.serviceAccountName, 'webhook');
    for (const o of objects) {
      if (['ServiceAccount', 'Service', 'Deployment', 'Certificate', 'Issuer'].includes(o.kind)) {
        assert.equal(o.metadata.namespace, 'cert-manager', `${o.kind}/${o.metadata.name} placement`);
      } else if (['ClusterRole', 'ClusterRoleBinding', 'APIService'].includes(o.kind)) {
        assert.equal(o.metadata.namespace, undefined, `${o.kind}/${o.metadata.name} stays cluster-scoped`);
      }
    }
    const unknownStock = join(base, 'unknown-kind.stock.yaml');
    writeFileSync(unknownStock, readFileSync(stock, 'utf8') +
      '\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: unexpected\n');
    env.STOCK_FIXTURE = unknownStock;
    assert.notEqual(run(`helm() { cat "$STOCK_FIXTURE"; }\nexport TLS_SELECTION=cluster-1\n${blocks[1]}\n${blocks[2]}`).status, 0,
      'an unreviewed chart kind must stop rendering');
    env.STOCK_FIXTURE = stock;
    for (const o of objects.filter(o => ['Role', 'ClusterRole'].includes(o.kind))) {
      for (const rule of o.rules) {
        if (rule.resources.some(r => ['secrets', 'configmaps', '*'].includes(r)) && rule.verbs.some(v => ['get', 'list', 'watch', '*'].includes(v))) {
          assert.equal(o.kind, 'Role', 'no cluster-wide Secret/configmap read');
          assert.ok(rule.resourceNames?.length, 'all core read grants are name-limited');
          if (rule.resources.includes('secrets')) assert.deepEqual(rule.verbs, ['get']);
        }
      }
    }
    // Execute runtime Secret construction against a synthetic kubectl, never a cluster.
    env.HOSTINGDE_API_KEY = 'synthetic-runtime-key';
    const runtime = run(`export TLS_SELECTION=cluster-1\n${blocks[1]}\nkubectl() {
      printf '%s\\n' "$@" >> "$CLUSTER_WORK_DIR/kubectl-args"
      for arg in "$@"; do case "$arg" in --from-file=HOSTINGDE_API_KEY=*) cat "\${arg#--from-file=HOSTINGDE_API_KEY=}" > "$CLUSTER_WORK_DIR/runtime-key";; esac; done
    }\n${blocks[3]}`);
    assert.equal(runtime.status, 0, runtime.stderr);
    assert.equal(readFileSync(join(base, 'runtime-key'), 'utf8'), 'synthetic-runtime-key');
    assert.match(readFileSync(join(base, 'kubectl-args'), 'utf8'), /create\nsecret\ngeneric\ndns-token/);
    assert.match(readFileSync(join(base, 'kubectl-args'), 'utf8'), /--context\nfixture\napply\n-f\n/,
      'mixed-namespace manifest apply must not override its explicit namespaces');
    const storage = run(blocks[5]);
    assert.equal(storage.status, 0, storage.stderr);
    const pvc = yaml(join(base, 'forgejo-state.pvc.yaml'));
    assert.deepEqual(pvc.metadata, { name: 'state', namespace: 'application' });
    assert.equal(pvc.spec.resources.requests.storage, '20Gi');
    assert.equal(pvc.spec.storageClassName, 'local-path');
    delete record.storage['forgejo-state'];
    writeFileSync(values, JSON.stringify(record));
    assert.notEqual(run(blocks[5]).status, 0, 'missing claim must stop reconstruction');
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
  const guestSection = readme.split('### Retain guest SSH connection inputs\n')[1].split('\n## ')[0];
  const guestProducer = [...guestSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
  env.VM_ID = 'node';
  env.HOST = '192.0.2.10';
  env.SSH_USER = 'debian';
  env.SSH_PUBLIC_KEY_FILE = join(temporary, 'approved.pub');
  env.SSH_IDENTITY_FILE = join(temporary, 'approved-private-key');
  writeFileSync(env.SSH_PUBLIC_KEY_FILE, 'ssh-ed25519 AAAA fixture\n');
  writeFileSync(env.SSH_IDENTITY_FILE, 'synthetic unused fixture\n');
  const retainedGuest = run(`direnv() { :; }\n${guestProducer}`);
  assert.equal(retainedGuest.status, 0, retainedGuest.stderr);
  let retained = yaml(values);
  assert.equal(retained.sshAccess.identities.administrator.privateKeyFile, env.SSH_IDENTITY_FILE);
  assert.deepEqual(retained.sshAccess.endpoints.node.aliases, ['cluster-1-node1', 'c1n1']);
  assert.equal(retained.sshAccess.endpoints.node.hostKeys, undefined);
  assert.equal(retained.sshAccess.endpoints.node.knownHostsFile, undefined);
  assert.notEqual(run(`direnv() { :; }\n${guestProducer}`).status, 0, 'existing guest binding is not overwritten');

  const proxmox = readFileSync(new URL('../docs/proxmox.md', import.meta.url), 'utf8');
  const providerSection = proxmox.split('### Retain provider SSH inputs\n')[1].split('\n## ')[0];
  const providerProducer = [...providerSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1]
    .replace('export PVE_PUBLIC_KEY_FILE="$HOME/.ssh/proxmox-admin.pub"', 'export PVE_PUBLIC_KEY_FILE="$SSH_PUBLIC_KEY_FILE"');
  env.PVE_SSH_CONFIG = join(temporary, 'supplied-proxmox.config');
  env.PVE_SSH_HOST = 'root@pve.example.invalid';
  env.PROVIDER_ENTRY = 'pve';
  writeFileSync(env.PVE_SSH_CONFIG, 'Host pve.example.invalid\n  HostName pve.example.invalid\n  User root\n');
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
  assert.equal(retained.sshAccess.endpoints['proxmox-administration'].hostKeys, undefined);
  assert.equal(retained.sshAccess.endpoints['proxmox-administration'].knownHostsFile, undefined);

  // Execute the native public YAML snippets with synthetic pass, never a real store.
  const dnsSources = [['Base', docs.split('### Retain the supplied DNS credential\n')[1].split('\n### ')[0]]];
  if (process.env.JOURNEY_FILE) {
    const journey = readFileSync(process.env.JOURNEY_FILE, 'utf8');
    dnsSources.push(['Journey', journey.split('### Prepare the certificate credential\n')[1].split('\n### ')[0]]);
  }
  const beforeDNS = structuredClone(retained);
  for (const [source, dnsSection] of dnsSources) {
    const dnsBlocks = [...dnsSection.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
    assert.equal(dnsBlocks.length, 3, `${source}: registration, retention and retrieval`);
    const store = join(temporary, `${source}-protected-store`);
    mkdirSync(store);
    env.PASSWORD_STORE_DIR = store;
    env.HOSTINGDE_API_KEY = 'synthetic-runtime-token';
    env.HOSTINGDE_OPERATOR_API_KEY = 'synthetic-operator-token-never-copy';
    env.DNS_PROVIDER_ENTRY = 'selected-zone-runtime';
    env.DNS_ZONE = 'example.invalid';
    env.DNS_PASS_ENTRY = 'clusters/cluster-1/hostingde-dns01';
    env.EXPECTED_RUNTIME_KEY = env.HOSTINGDE_API_KEY;
    env.PASS_LOG = join(temporary, `${source}-pass.log`);
    writeFileSync(env.PASS_LOG, '');
    env.WORK_DIR = join(temporary, 'installation');
    retained = structuredClone(beforeDNS);
    retained.credentials = { passStore: `${source}-protected-store` };
    retained.providers['service-dns'] = { type: 'hostingde', scope: { zone: 'example.invalid' },
      credentials: { passEntry: 'operator/not-a-runtime-input' } };
    retained.dns = { provider: 'service-dns', root: 'example.invalid' };
    retained.clusters['cluster-2'] = { ...retained.clusters['cluster-1'] };
    retained.clusters['cluster-3'] = { ...retained.clusters['cluster-1'] };
    writeFileSync(values, JSON.stringify(retained));
    const mockPass = `pass() {
      printf '%s %s\\n' "$1" "\${@: -1}" >> "$PASS_LOG"
      case "$1" in
        show) cat "$PASSWORD_STORE_DIR/$2.gpg" ;;
        insert) mkdir -p "$(dirname "$PASSWORD_STORE_DIR/$3.gpg")"; cat > "$PASSWORD_STORE_DIR/$3.gpg" ;;
        *) return 1 ;;
      esac
    }\n`;
    // Journey reads the supplied key interactively; feed only this synthetic input.
    const registerScript = source === 'Journey'
      ? `{ ${dnsBlocks[0]}\n} < <(printf '%s\\n' "$EXPECTED_RUNTIME_KEY")`
      : dnsBlocks[0];
    const registeredDNS = run(mockPass + registerScript + '\n' + dnsBlocks[1]);
    assert.equal(registeredDNS.status, 0, `${source}: ${registeredDNS.stderr}`);
    retained = yaml(values);
    const canonical = { type: 'hostingde', scope: { zone: env.DNS_ZONE }, credentials: { passEntry: env.DNS_PASS_ENTRY } };
    assert.deepEqual(retained.providers[env.DNS_PROVIDER_ENTRY], canonical);
    assert.deepEqual(retained.protectedInputs, beforeDNS.protectedInputs, 'no per-cluster duplicate registration');
    assert.equal(retained.dns.provider, 'service-dns', 'operator DNS selection remains unchanged');
    const encryptedEntry = join(store, `${env.DNS_PASS_ENTRY}.gpg`);
    assert.equal(readFileSync(encryptedEntry, 'utf8'), env.EXPECTED_RUNTIME_KEY);
    assert.equal(run(mockPass + dnsBlocks[1]).status, 0, `${source}: identical supplied bytes can be checked again`);
    env.HOSTINGDE_API_KEY = 'different-synthetic-value';
    assert.notEqual(run(mockPass + dnsBlocks[1]).status, 0, `${source}: a different key cannot overwrite the retained one`);
    assert.equal(readFileSync(encryptedEntry, 'utf8'), env.EXPECTED_RUNTIME_KEY);
    delete env.HOSTINGDE_API_KEY; // Fresh-shell retrieval must not depend on supplied bytes.
    const registeredRecord = readFileSync(values, 'utf8');
    for (const cluster of ['cluster-1', 'cluster-2', 'cluster-3', 'cluster-1']) {
      env.CLUSTER_ID = cluster;
      const resumed = run(mockPass + dnsBlocks[2] + `
        bash -c 'test "$HOSTINGDE_API_KEY" = "$EXPECTED_RUNTIME_KEY"
          test "$HOSTINGDE_API_KEY" != "$HOSTINGDE_OPERATOR_API_KEY"
          printf %s "$HOSTINGDE_API_KEY" > "$CLUSTER_WORK_DIR/$CLUSTER_ID-runtime-key"'`);
      assert.equal(resumed.status, 0, `${source}: ${cluster}: ${resumed.stderr}`);
      assert.equal(readFileSync(join(base, `${cluster}-runtime-key`), 'utf8'), env.EXPECTED_RUNTIME_KEY);
      assert.equal(readFileSync(values, 'utf8'), registeredRecord, 'reuse does not change inventory');
    }
    assert.equal(readFileSync(env.PASS_LOG, 'utf8').split('\n').filter(line => line.startsWith('insert ')).length, 1,
      'three clusters and restart retain exactly one encrypted entry');
    assert.ok(readFileSync(env.PASS_LOG, 'utf8').trim().split('\n').every(line => line.endsWith(env.DNS_PASS_ENTRY)),
      'operator credential is never read or propagated');
    env.DNS_ZONE = 'different.invalid';
    assert.notEqual(run(mockPass + dnsBlocks[2]).status, 0, `${source}: wrong zone rejected`);
    env.DNS_ZONE = 'example.invalid';
    env.PASSWORD_STORE_DIR = join(temporary, 'wrong-store');
    assert.notEqual(run(mockPass + dnsBlocks[2]).status, 0, `${source}: wrong store rejected`);
    env.PASSWORD_STORE_DIR = store;
    retained.providers[env.DNS_PROVIDER_ENTRY].type = 'hetzner';
    writeFileSync(values, JSON.stringify(retained));
    assert.notEqual(run(mockPass + dnsBlocks[2]).status, 0, `${source}: wrong provider type rejected`);
    writeFileSync(values, registeredRecord);
    assert.notEqual(run(mockPass + registerScript).status, 0, `${source}: existing registration cannot be overwritten`);
  }
  retained = beforeDNS;
  env.CLUSTER_ID = 'cluster-1';
  const store = join(temporary, 'protected-store');
  mkdirSync(store);
  env.PASSWORD_STORE_DIR = store;
  retained.credentials = { passStore: 'protected-store' };
  const mockPass = `pass() {
    case "$1" in
      show) cat "$PASSWORD_STORE_DIR/$2.gpg" ;;
      insert) mkdir -p "$(dirname "$PASSWORD_STORE_DIR/$3.gpg")"; cat > "$PASSWORD_STORE_DIR/$3.gpg" ;;
      *) return 1 ;;
    esac
  }\n`;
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
      user: 'debian', identity: 'admin',
      configFile: 'guest/ssh.config' } } } };
  const loader = readFileSync(new URL('../installation.envrc', import.meta.url), 'utf8');
  const projections = loader.slice(loader.indexOf('base_public_paths()'), loader.indexOf('# A failing .envrc'));
  const refresh = `${projections}\nbase_public_paths && base_public_ssh && base_public_trust`;
  writeFileSync(env.VALUES, JSON.stringify(publicRecord));
  const validProjection = run(refresh);
  assert.equal(validProjection.status, 0, validProjection.stderr);
  const guestConfig = readFileSync(join(projectionRoot, 'guest/ssh.config'), 'utf8');
  assert.match(guestConfig, /StrictHostKeyChecking ask/);
  assert.doesNotMatch(guestConfig, /UserKnownHostsFile|GlobalKnownHostsFile|HostKeyAlgorithms|accept-new|StrictHostKeyChecking (?:no|off)/i);
  const rootConfig = readFileSync(join(projectionRoot, 'ssh.config'), 'utf8');
  assert.doesNotMatch(rootConfig, /UserKnownHostsFile|GlobalKnownHostsFile|HostKeyAlgorithms|accept-new|StrictHostKeyChecking (?:no|off)/i);
  const rootEffective = selected => spawnSync('ssh', ['-G', '-F', join(projectionRoot, 'ssh.config'), 'c1n1'], {
    env: { ...process.env, BARTL_SSH_CONFIG: selected }, encoding: 'utf8' });
  const selectedRoot = rootEffective(join(projectionRoot, 'ssh.config'));
  assert.equal(selectedRoot.status, 0, selectedRoot.stderr);
  assert.match(selectedRoot.stdout, /hostname 192.0.2.10/);
  assert.match(selectedRoot.stdout, /stricthostkeychecking ask/);
  assert.match(selectedRoot.stdout, /userknownhostsfile .*\.ssh\/known_hosts/);
  assert.doesNotMatch(rootEffective('/another-installation/ssh.config').stdout, /hostname 192.0.2.10/,
    'a different selected installation cannot resolve this root alias');
  assert.equal(existsSync(join(projectionRoot, 'guest/known_hosts')), false);
  const effective = spawnSync('ssh', ['-G', '-F', join(projectionRoot, 'guest/ssh.config'), 'c1n1'], { encoding: 'utf8' });
  assert.equal(effective.status, 0, effective.stderr);
  assert.match(effective.stdout, /userknownhostsfile .*\.ssh\/known_hosts/);
  const protectedFiles = ['.envrc', '.gitignore', 'README.md', 'AGENTS.md', '.git/config', 'identity.pub', 'ssh.config', 'guest/ssh.config'];
  const snapshots = new Map(protectedFiles.map(file => [file, readFileSync(join(projectionRoot, file), 'utf8')]));
  const badDestinations = [
    ...['.envrc', 'installation.yaml', '.git/config', 'nested/.envrc', 'ssh.config', '.gitignore', 'README.md', 'AGENTS.md',
      'INSTALLATION.YAML', '.ENVRC', '.GIT/config', '.GITIGNORE', 'readme.MD', 'agents.MD', 'SSH.CONFIG'].map(path =>
      [path, record => { record.sshAccess.identities.admin.publicKeyFile = path; }]),
    ['duplicate', record => { record.sshAccess.identities.admin.publicKeyFile = 'guest/ssh.config'; }],
    ['ancestor', record => { record.sshAccess.identities.admin.publicKeyFile = 'guest'; }],
    ['casefold duplicate', record => { record.sshAccess.identities.admin.publicKeyFile = 'GUEST/SSH.CONFIG'; }],
    ['casefold ancestor', record => { record.sshAccess.identities.admin.publicKeyFile = 'GUEST'; }],
    ['trust/root config', record => { record.certificateAuthorities = { ca: { certificates: 'unused', files: ['ssh.config'] } }; }],
    ['trust/endpoint config', record => { record.certificateAuthorities = { ca: { certificates: 'unused', files: ['guest/ssh.config'] } }; }],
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
  // Removed application SSH custody is not a projection input or file producer.
  const application = structuredClone(publicRecord);
  application.serviceAccess = { app: { ssh: { host: 'git.example.invalid', port: 2222,
    hostKeys: ['ssh-ed25519 AAAA fixture'], knownHostsFile: 'app/known_hosts', publicKeyFile: 'app/host.pub' } } };
  writeFileSync(env.VALUES, JSON.stringify(application));
  assert.equal(run(refresh).status, 0);
  assert.equal(existsSync(join(projectionRoot, 'app/known_hosts')), false);
  assert.equal(existsSync(join(projectionRoot, 'app/host.pub')), false);
  for (const document of [readme, proxmox, readFileSync(new URL('../docs/hetzner.md', import.meta.url), 'utf8')]) {
    assert.doesNotMatch(document, /accept-new|UserKnownHostsFile|GlobalKnownHostsFile|HostKeyAlgorithms|SSH_HOST_KEYS|SSH_KNOWN_HOSTS_FILE|PVE_HOST_KEYS|PVE_KNOWN_HOSTS_FILE/);
    assert.doesNotMatch(document, /retain-verified-guest-ssh-inputs/);
    assert.match(document, /global TOFU procedure/);
    assert.doesNotMatch(document, /ssh-keygen -lf \/etc\/ssh\/ssh_host_|console observation|fingerprint obtained through|obtain its SSH fingerprint/i);
  }
  console.log('PASS: typed inventory derives native DNS01 issuer/webhook and PVC inputs; missing selections stop reconstruction.');
} finally { rmSync(temporary, { recursive: true, force: true }); }
