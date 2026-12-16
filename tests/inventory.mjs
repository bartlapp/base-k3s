// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Native public transformations only: no service, pass store or real identity.
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'base-inventory-')));
const values = join(temporary, 'installation.yaml');
const base = join(temporary, 'base');
mkdirSync(base);
const docs = readFileSync(new URL('../docs/k3s.md', import.meta.url), 'utf8');
assert.doesNotMatch(docs, /hostFacts|KUBE_SYSTEM_UID|kubeSystemUid|caSha256/,
  'the base recipe must not retain unused host facts or cluster identity observations');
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
  const bootstrapGuard = docs.split('## Enable workstation access\n')[1].match(/```bash\n([^\n]+)/)[1];
  for (const kubeconfig of [{ context: 'fixture' }, {}, { context: 'fixture', access: {} },
    { context: 'fixture', credential: { passEntry: 'issued/exec' } }, { context: 'fixture', unexpected: true }]) {
    writeFileSync(values, JSON.stringify({ clusters: { 'cluster-1': { kubeconfig } } }));
    const result = run(bootstrapGuard);
    assert.equal(result.status === 0, Object.keys(kubeconfig).length === 1 && kubeconfig.context === 'fixture',
      'first access requires a context-only record');
  }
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
  const selectorSection = readme.split('## Reconstruct direnv context files\n')[1].split('\n## ')[0];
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
  env.SSH_PRIVATE_KEY_FILE = join(temporary, 'approved-private-key');
  writeFileSync(env.SSH_PUBLIC_KEY_FILE, 'ssh-ed25519 AAAA fixture\n');
  writeFileSync(env.SSH_PRIVATE_KEY_FILE, 'synthetic unused fixture\n');
  const retainedGuest = run(`direnv() { :; }\n${guestProducer}`);
  assert.equal(retainedGuest.status, 0, retainedGuest.stderr);
  let retained = yaml(values);
  assert.equal(retained.sshAccess.endpoints.node.privateKeyFile, env.SSH_PRIVATE_KEY_FILE);
  assert.equal(retained.sshAccess.identities, undefined, 'client public-key metadata is not retained');
  assert.deepEqual(retained.sshAccess.endpoints.node.aliases, ['cluster-1-node1', 'c1n1']);
  assert.equal(retained.sshAccess.endpoints.node.hostKeys, undefined);
  assert.equal(retained.sshAccess.endpoints.node.knownHostsFile, undefined);
  assert.notEqual(run(`direnv() { :; }\n${guestProducer}`).status, 0, 'existing guest binding is not overwritten');

  const proxmox = readFileSync(new URL('../docs/proxmox.md', import.meta.url), 'utf8');
  const providerSection = proxmox.split('### Retain provider SSH inputs\n')[1].split('\n## ')[0];
  const providerProducer = [...providerSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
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
  assert.equal(retained.providers.pve.credentials.file, 'ssh.config');
  assert.equal(retained.sshAccess.endpoints['proxmox-administration'].hostKeys, undefined);
  assert.equal(retained.sshAccess.endpoints['proxmox-administration'].knownHostsFile, undefined);

  // Execute the native public YAML snippets with synthetic pass, never a real store.
  const baseDNS = docs.split('### Retain the supplied DNS credential\n')[1].split('\n### ')[0];
  const nativeDNSBlocks = [...baseDNS.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
  const dnsSources = [['Base', baseDNS]];
  if (process.env.JOURNEY_FILE) {
    const journey = readFileSync(process.env.JOURNEY_FILE, 'utf8');
    const journeyDNS = journey.split('### Prepare the certificate credential\n')[1].split('\n### ')[0];
    assert.match(journeyDNS, /#retain-the-supplied-dns-credential/);
    assert.match(journeyDNS, /existing binding.*skip.*collection\/registration\/retention/);
    dnsSources.push(['Journey', journeyDNS]);
    // The creation block must work before direnv activation, using only the
    // same WORK_DIR/VALUES interface that public package procedures consume.
    const creation = [...journey.split('## 3. Create the installation and secrets repositories\n')[1]
      .split('\n## ')[0].matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
    const creationRoot = join(temporary, 'creation-example');
    const created = spawnSync('bash', ['-c', `set -euo pipefail\n${creation}
      test "$VALUES" = "$WORK_DIR/installation.yaml"
      test "$PWD" = "$WORK_DIR"
      test "$PASSWORD_STORE_DIR" = "$(dirname "$WORK_DIR")/fixture-secrets"
    `], { env: { ...process.env, GMBH_REPO: dirname(dirname(dirname(process.env.JOURNEY_FILE))),
      WORK_DIR: creationRoot, CUSTOMER_ID: 'fixture', INSTALLATION_ID: 'fixture',
      BASE_DOMAIN: 'example.invalid' }, encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    const createdRecord = yaml(join(creationRoot, 'installation.yaml'));
    assert.equal(createdRecord.customer, 'fixture');
    assert.equal(createdRecord.installation, 'fixture');
    assert.equal(createdRecord.credentials.passStore, 'fixture-secrets');
    assert.equal(createdRecord.dns.root, 'example.invalid');
    // Resume a supplied-only installation, retaining its first infrastructure
    // provider before executing the literal public cluster-definition block.
    const providerSection = journey.split('## 4. Retain supplied provider access\n')[1].split('\n## ')[0];
    const providerBlocks = [...providerSection.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
    const tokenInput = providerBlocks.find(script => script.includes('HETZNER_ACME_TOKEN'));
    const providerScript = providerBlocks.find(script => script.includes('strenv(PROVIDER_ENTRY)'));
    assert.ok(tokenInput && providerScript, 'provider input is selected at its consuming handoff');
    const provisionSection = journey.split('### Provision only missing clusters\n')[1].split('\n### ')[0];
    const selectProvider = [...provisionSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
    assert.match(provisionSection, /#4-retain-supplied-provider-access/);
    const hetzner = readFileSync(new URL('../docs/hetzner.md', import.meta.url), 'utf8');
    const defineSection = hetzner.split('## Define the new cluster\n')[1].split('\n## ')[0];
    const defineCluster = [...defineSection.matchAll(/```bash\n([\s\S]*?)```/g)][1][1];
    const accessSection = hetzner.split('## Create the VM with Hetzner\n')[1];
    const verifySelectedAccess = [...accessSection.matchAll(/```bash\n([\s\S]*?)```/g)][0][1];
    env.BASE_LOADER = new URL('../installation.envrc', import.meta.url).pathname;
    const activateProvider = `
      cd "$WORK_DIR"
      watch_file() { :; }
      log_error() { printf '%s\\n' "$*" >&2; }
      source "$BASE_LOADER"
      load_cluster "$NEW_CLUSTER_ID"
      load_hetzner
      ${verifySelectedAccess}
    `;
    const validateProviderFixture = process.env.BARTL_VALIDATOR
      ? (await import(pathToFileURL(process.env.BARTL_VALIDATOR).href)).validateInstallation : null;
    const savedEnv = { ...env };
    if (validateProviderFixture) assert.deepEqual(validateProviderFixture(createdRecord), { valid: true, errors: [] });
    const fixture = {
      schemaVersion: 1, dns: { root: 'example.invalid' },
      customer: 'supplied-customer', installation: 'supplied-installation',
      credentials: { passStore: 'supplied-secrets' },
      clusters: { 'cluster-1': { management: 'external', ownership: 'external',
        kubeconfig: { context: 'supplied-context' }, observed: { api: { endpoint: 'https://192.0.2.10:6443' } } } },
      providers: {},
    };
    env.WORK_DIR = join(temporary, 'supplied-installation');
    mkdirSync(env.WORK_DIR);
    env.PASSWORD_STORE_DIR = join(temporary, fixture.credentials.passStore);
    mkdirSync(env.PASSWORD_STORE_DIR);
    const providerInventory = join(env.WORK_DIR, 'installation.yaml');
    const suppliedAccess = join(env.WORK_DIR, 'supplied-native-kubeconfig');
    const nativeSuppliedAccess = JSON.stringify({
      apiVersion: 'v1', kind: 'Config', 'current-context': 'supplied-context',
      contexts: [{ name: 'supplied-context', context: { cluster: 'supplied', user: 'supplied' } }],
      clusters: [{ name: 'supplied', cluster: { server: 'https://192.0.2.10:6443',
        'certificate-authority-data': 'Zml4dHVyZQ==' } }],
      users: [{ name: 'supplied', user: { token: 'synthetic-supplied-token' } }],
    });
    writeFileSync(suppliedAccess, nativeSuppliedAccess);
    env.VALUES = providerInventory;
    env.PROVIDER_ENTRY = 'customer-cloud'; // Deliberately not the example "hetzner".
    env.HETZNER_PROJECT = 'selected-project';
    env.HETZNER_ACME_TOKEN = 'synthetic-project-token';
    delete env.HCLOUD_TOKEN;
    env.CUSTOMER_ID = fixture.customer;
    env.INSTALLATION_ID = fixture.installation;
    env.NEW_CLUSTER_ID = 'cluster-2';
    env.NEW_VM_ID = 'vm-2';
    env.CLUSTER_LOCATION = 'hel1';
    env.CLUSTER_SERVER_TYPE = 'cpx32';
    env.PASS_LOG = join(temporary, 'hetzner-pass.log');
    writeFileSync(env.PASS_LOG, '');
    const mockProviderPass = `pass() {
      printf '%s %s\\n' "$1" "\${@: -1}" >> "$PASS_LOG"
      case "$1" in
        show) test "\${DENY_PROVIDER_ACCESS:-0}" != 1 || return 1; cat "$PASSWORD_STORE_DIR/$2.gpg" ;;
        insert)
          yq -e '.providers[strenv(PROVIDER_ENTRY)] == null and .clusters[strenv(NEW_CLUSTER_ID)] == null' "$VALUES" >/dev/null || return 1
          mkdir -p "$(dirname "$PASSWORD_STORE_DIR/$3.gpg")"; cat > "$PASSWORD_STORE_DIR/$3.gpg"
          ;;
        *) return 1 ;;
      esac
    }\n`;
    writeFileSync(providerInventory, JSON.stringify(fixture));
    if (validateProviderFixture) assert.deepEqual(validateProviderFixture(fixture), { valid: true, errors: [] });
    const firstProvider = run(mockProviderPass + tokenInput + providerScript + selectProvider + defineCluster + activateProvider);
    assert.equal(firstProvider.status, 0, firstProvider.stderr);
    const withProvider = yaml(providerInventory);
    if (validateProviderFixture) assert.deepEqual(validateProviderFixture(withProvider), { valid: true, errors: [] });
    assert.equal(withProvider.customer, fixture.customer);
    assert.equal(withProvider.installation, fixture.installation);
    assert.deepEqual(withProvider.credentials, fixture.credentials);
    assert.deepEqual(withProvider.clusters['cluster-1'], fixture.clusters['cluster-1']);
    assert.equal(withProvider.vms['vm-2'].provider, 'customer-cloud');
    assert.deepEqual(withProvider.providers['customer-cloud'], {
      type: 'hetzner', scope: { project: 'selected-project' },
      credentials: { passEntry: 'providers/customer-cloud/token' },
    });
    assert.equal(readFileSync(suppliedAccess, 'utf8'), nativeSuppliedAccess);
    const tokenFile = join(env.PASSWORD_STORE_DIR, 'providers/customer-cloud/token.gpg');
    assert.equal(readFileSync(tokenFile, 'utf8'), env.HETZNER_ACME_TOKEN);
    const beforeReuse = readFileSync(providerInventory, 'utf8');
    env.HCLOUD_TOKEN = 'must-not-replace-existing-token';
    const reusedProvider = run(mockProviderPass + providerScript + activateProvider);
    assert.equal(reusedProvider.status, 0, `existing access needs no supplied token: ${reusedProvider.stderr}`);
    assert.equal(readFileSync(providerInventory, 'utf8'), beforeReuse, 'reuse preserves the exact record');
    assert.equal(readFileSync(tokenFile, 'utf8'), 'synthetic-project-token');
    delete env.HCLOUD_TOKEN;
    assert.equal(run(mockProviderPass + providerScript + activateProvider).status, 0, 'resumption retrieves access without bootstrap environment');
    env.HCLOUD_TOKEN = 'must-not-replace-existing-token';
    env.DENY_PROVIDER_ACCESS = '1';
    assert.notEqual(run(mockProviderPass + providerScript + activateProvider).status, 0, 'unavailable retained access stops');
    assert.equal(readFileSync(providerInventory, 'utf8'), beforeReuse);
    assert.equal(readFileSync(tokenFile, 'utf8'), 'synthetic-project-token');
    delete env.DENY_PROVIDER_ACCESS;
    env.HETZNER_PROJECT = 'wrong-project';
    assert.notEqual(run(mockProviderPass + providerScript).status, 0, 'project mismatch is not a new registration');
    assert.equal(readFileSync(providerInventory, 'utf8'), beforeReuse);
    env.HETZNER_PROJECT = 'selected-project';
    const invalidProvider = structuredClone(withProvider);
    invalidProvider.providers['customer-cloud'].credentials = {};
    writeFileSync(providerInventory, JSON.stringify(invalidProvider));
    const beforeInvalid = readFileSync(providerInventory, 'utf8');
    assert.notEqual(run(mockProviderPass + providerScript + activateProvider).status, 0, 'invalid binding stops without replacement');
    assert.equal(readFileSync(providerInventory, 'utf8'), beforeInvalid);
    writeFileSync(providerInventory, JSON.stringify(fixture));
    const beforeConflictingEntry = readFileSync(providerInventory, 'utf8');
    assert.notEqual(run(mockProviderPass + providerScript).status, 0,
      'an absent binding cannot replace different encrypted bytes');
    assert.equal(readFileSync(providerInventory, 'utf8'), beforeConflictingEntry,
      'a new provider is recorded only after successful encrypted readback');
    assert.equal(readFileSync(tokenFile, 'utf8'), 'synthetic-project-token');
    assert.equal(readFileSync(env.PASS_LOG, 'utf8').split('\n').filter(line => line.startsWith('insert ')).length, 1);
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, savedEnv);
  }
  const beforeDNS = structuredClone(retained);
  for (const [source, dnsSection] of dnsSources) {
    const dnsBlocks = [...dnsSection.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
    assert.equal(dnsBlocks.length, source === 'Journey' ? 1 : 3,
      `${source}: only new-key collection belongs to the Journey; Base owns retention/retrieval`);
    const retrievalScript = nativeDNSBlocks[2];
    const store = join(temporary, `${source}-protected-store`);
    mkdirSync(store);
    env.PASSWORD_STORE_DIR = store;
    env.HOSTINGDE_API_KEY = 'synthetic-runtime-token';
    env.HOSTINGDE_OPERATOR_API_KEY = 'synthetic-operator-token-never-copy';
    env.DNS_PROVIDER_ENTRY = 'selected-zone-runtime';
    env.DNS_ZONE = 'example.invalid';
    env.DNS_PASS_ENTRY = 'clusters/cluster-1/hostingde-dns01';
    env.EXPECTED_RUNTIME_KEY = env.HOSTINGDE_API_KEY;
    env.SUPPLIED_RUNTIME_KEY = env.EXPECTED_RUNTIME_KEY;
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
    // Execute the Journey's actual input block followed by its public owner.
    const collectScript = source === 'Journey'
      ? `{ ${dnsBlocks[0]}\n} < <(printf '%s\\n' "$SUPPLIED_RUNTIME_KEY")\n`
      : '';
    const registerScript = collectScript + nativeDNSBlocks[0];
    const retentionScript = nativeDNSBlocks[1];
    const registeredDNS = run(mockPass + registerScript + '\n' + retentionScript);
    assert.equal(registeredDNS.status, 0, `${source}: ${registeredDNS.stderr}`);
    retained = yaml(values);
    const canonical = { type: 'hostingde', scope: { zone: env.DNS_ZONE }, credentials: { passEntry: env.DNS_PASS_ENTRY } };
    assert.deepEqual(retained.providers[env.DNS_PROVIDER_ENTRY], canonical);
    assert.deepEqual(retained.protectedInputs, beforeDNS.protectedInputs, 'no per-cluster duplicate registration');
    assert.equal(retained.dns.provider, 'service-dns', 'operator DNS selection remains unchanged');
    const encryptedEntry = join(store, `${env.DNS_PASS_ENTRY}.gpg`);
    assert.equal(readFileSync(encryptedEntry, 'utf8'), env.EXPECTED_RUNTIME_KEY);
    const registeredBeforeReplay = readFileSync(values, 'utf8');
    assert.equal(run(mockPass + retentionScript).status, 0,
      `${source}: the owning retention procedure checks identical bytes without replacing them`);
    assert.equal(readFileSync(values, 'utf8'), registeredBeforeReplay);
    env.HOSTINGDE_API_KEY = 'different-synthetic-value';
    env.SUPPLIED_RUNTIME_KEY = env.HOSTINGDE_API_KEY;
    assert.notEqual(run(mockPass + retentionScript).status, 0,
      `${source}: a different key cannot overwrite the retained one`);
    // The owner must also preserve existing encrypted bytes when registering a
    // previously absent reference, not merely reject a duplicate provider ID.
    const unregistered = structuredClone(retained);
    delete unregistered.providers[env.DNS_PROVIDER_ENTRY];
    writeFileSync(values, JSON.stringify(unregistered));
    assert.notEqual(run(mockPass + registerScript + '\n' + retentionScript).status, 0,
      `${source}: a new binding cannot replace different encrypted bytes`);
    assert.equal(readFileSync(encryptedEntry, 'utf8'), env.EXPECTED_RUNTIME_KEY);
    writeFileSync(values, JSON.stringify(unregistered));
    env.SUPPLIED_RUNTIME_KEY = env.EXPECTED_RUNTIME_KEY;
    env.HOSTINGDE_API_KEY = env.EXPECTED_RUNTIME_KEY;
    assert.equal(run(mockPass + registerScript + '\n' + retentionScript).status, 0,
      `${source}: a new binding may retain the already-identical encrypted entry`);
    writeFileSync(values, registeredBeforeReplay);
    assert.equal(readFileSync(encryptedEntry, 'utf8'), env.EXPECTED_RUNTIME_KEY);
    delete env.HOSTINGDE_API_KEY; // Fresh-shell retrieval must not depend on supplied bytes.
    delete env.SUPPLIED_RUNTIME_KEY; // Existing bindings skip Journey's input prompt.
    const registeredRecord = readFileSync(values, 'utf8');
    for (const cluster of ['cluster-1', 'cluster-2', 'cluster-3', 'cluster-1']) {
      env.CLUSTER_ID = cluster;
      const resumed = run(mockPass + retrievalScript + `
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
    assert.notEqual(run(mockPass + retrievalScript).status, 0, `${source}: wrong zone rejected`);
    env.DNS_ZONE = 'example.invalid';
    env.PASSWORD_STORE_DIR = join(temporary, `${source}-wrong-store`);
    const wrongStoreEntry = join(env.PASSWORD_STORE_DIR, `${env.DNS_PASS_ENTRY}.gpg`);
    mkdirSync(join(env.PASSWORD_STORE_DIR, env.DNS_PASS_ENTRY, '..'), { recursive: true });
    writeFileSync(wrongStoreEntry, env.EXPECTED_RUNTIME_KEY);
    const logBeforeWrongStore = readFileSync(env.PASS_LOG, 'utf8');
    assert.notEqual(run(mockPass + retrievalScript).status, 0,
      `${source}: wrong store rejected even with the same entry path and bytes`);
    assert.equal(readFileSync(env.PASS_LOG, 'utf8'), logBeforeWrongStore,
      `${source}: inventory/store mismatch stops before credential retrieval`);
    env.PASSWORD_STORE_DIR = store;
    retained.providers[env.DNS_PROVIDER_ENTRY].type = 'hetzner';
    writeFileSync(values, JSON.stringify(retained));
    assert.notEqual(run(mockPass + retrievalScript).status, 0, `${source}: wrong provider type rejected`);
    writeFileSync(values, registeredRecord);
    env.SUPPLIED_RUNTIME_KEY = env.EXPECTED_RUNTIME_KEY;
    env.HOSTINGDE_API_KEY = env.EXPECTED_RUNTIME_KEY;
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
  retained.clusters['cluster-1'].observed = { api: { endpoint: 'https://192.0.2.10:6443' } };
  env.KUBE_CONTEXT = retained.clusters['cluster-1'].kubeconfig.context;
  const firstNativeAccess = JSON.stringify({ apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'native', cluster: { server: 'https://192.0.2.10:6443', 'certificate-authority-data': 'Zml4dHVyZQ==' } }],
    contexts: [{ name: env.KUBE_CONTEXT, context: { cluster: 'native', user: 'native', namespace: 'fixture' } }],
    users: [{ name: 'native', user: { token: 'synthetic-first-access-token' } }],
    'current-context': env.KUBE_CONTEXT });
  writeFileSync(join(base, 'kubeconfig'), firstNativeAccess, { mode: 0o600 });
  writeFileSync(values, JSON.stringify(retained));
  const firstAccessResult = run(mockPass + 'direnv() { :; }\n' + firstAccessProducer);
  assert.equal(firstAccessResult.status, 0, firstAccessResult.stderr);
  const accessRecord = yaml(values).clusters['cluster-1'].kubeconfig;
  assert.deepEqual(accessRecord.credential, { passEntry: 'clusters/cluster-1/exec-credential' },
    'first native access retains only the encrypted ExecCredential reference');
  assert.deepEqual(accessRecord.access, { certificateAuthorityData: 'Zml4dHVyZQ==', interactiveMode: 'Never', namespace: 'fixture' });
  assert.equal(JSON.parse(readFileSync(join(store, 'clusters/cluster-1/exec-credential.gpg'), 'utf8')).status.token, 'synthetic-first-access-token');
  const retainedAccess = readFileSync(values, 'utf8');
  const retainedExec = readFileSync(join(store, 'clusters/cluster-1/exec-credential.gpg'), 'utf8');
  assert.notEqual(run(mockPass + 'direnv() { :; }\n' + firstAccessProducer).status, 0,
    'resumption cannot overwrite an issued ExecCredential by rerunning creation');
  assert.equal(readFileSync(values, 'utf8'), retainedAccess);
  assert.equal(readFileSync(join(store, 'clusters/cluster-1/exec-credential.gpg'), 'utf8'), retainedExec);
  assert.equal(readFileSync(join(base, 'kubeconfig'), 'utf8'), firstNativeAccess,
    'native config view and retention never modify the original first-access input');
  const nativeCases = [
    ['certificate', input => {
      input.users[0].user = { 'client-certificate-data': Buffer.from('synthetic-client-certificate').toString('base64'),
        'client-key-data': Buffer.from('synthetic-client-key').toString('base64') };
    }, true],
    ['token-and-certificate', input => {
      input.users[0].user['client-certificate-data'] = Buffer.from('synthetic-client-certificate').toString('base64');
      input.users[0].user['client-key-data'] = Buffer.from('synthetic-client-key').toString('base64');
    }, true],
    ['partial-certificate', input => {
      input.users[0].user['client-certificate-data'] = Buffer.from('synthetic-client-certificate').toString('base64');
    }, false],
    ['exec', input => { input.users[0].user.exec = { apiVersion: 'client.authentication.k8s.io/v1',
      command: 'false', interactiveMode: 'Never' }; }, false],
    ['auth-provider', input => { input.users[0].user['auth-provider'] = { name: 'oidc' }; }, false],
    ['token-file', input => { input.users[0].user.tokenFile = '/protected/token'; }, false],
    ['impersonation', input => { input.users[0].user.as = 'someone'; }, false],
    ['proxy', input => { input.clusters[0].cluster['proxy-url'] = 'http://proxy.invalid'; }, false],
    ['tls-name', input => { input.clusters[0].cluster['tls-server-name'] = 'different.invalid'; }, false],
    ['insecure', input => { input.clusters[0].cluster['insecure-skip-tls-verify'] = true; }, false],
    ['wrong-endpoint', input => { input.clusters[0].cluster.server = 'https://other.invalid'; }, false],
  ];
  for (const [label, change, accepted] of nativeCases) {
    env.CLUSTER_ID = `supplied-${label}`;
    retained.clusters[env.CLUSTER_ID] = { management: 'external', ownership: 'external',
      kubeconfig: { context: env.KUBE_CONTEXT }, observed: { api: { endpoint: 'https://192.0.2.10:6443' } } };
    const input = JSON.parse(firstNativeAccess); change(input);
    writeFileSync(join(base, 'kubeconfig'), JSON.stringify(input));
    writeFileSync(values, JSON.stringify(retained));
    const unchanged = readFileSync(values, 'utf8');
    const produced = run(mockPass + 'direnv() { :; }\n' + firstAccessProducer);
    assert.equal(produced.status === 0, accepted, `${label}: ${produced.stderr}`);
    const entry = join(store, `clusters/${env.CLUSTER_ID}/exec-credential.gpg`);
    if (accepted) {
      assert.deepEqual(JSON.parse(readFileSync(entry, 'utf8')).status,
        { ...(input.users[0].user.token ? { token: input.users[0].user.token } : {}),
          clientCertificateData: 'synthetic-client-certificate', clientKeyData: 'synthetic-client-key' });
      assert.deepEqual(yaml(values).clusters[env.CLUSTER_ID].kubeconfig.access,
        { certificateAuthorityData: 'Zml4dHVyZQ==', interactiveMode: 'Never', namespace: 'fixture' });
      const withAccess = yaml(values);
      delete withAccess.clusters[env.CLUSTER_ID];
      const before = JSON.parse(unchanged);
      delete before.clusters[env.CLUSTER_ID];
      assert.deepEqual(withAccess, before, 'retention preserves every unrelated record entry');
    } else {
      assert.equal(readFileSync(values, 'utf8'), unchanged, `${label}: record unchanged`);
      assert.equal(existsSync(entry), false, `${label}: no credential was inserted`);
    }
    assert.deepEqual(JSON.parse(readFileSync(join(base, 'kubeconfig'), 'utf8')), input,
      `${label}: native protected input is never rewritten by retention`);
  }
  env.CLUSTER_ID = 'cluster-1';
  writeFileSync(join(base, 'kubeconfig'), firstNativeAccess);
  const projectionRoot = join(temporary, 'public-projection');
  mkdirSync(projectionRoot);
  mkdirSync(join(projectionRoot, '.git'));
  env.WORK_DIR = projectionRoot;
  env.VALUES = join(projectionRoot, 'installation.yaml');
  writeFileSync(join(projectionRoot, '.envrc'), 'preserve executable selector\n');
  writeFileSync(join(projectionRoot, '.git/config'), 'preserve Git configuration\n');
  for (const file of ['.gitignore', 'README.md', 'AGENTS.md']) writeFileSync(join(projectionRoot, file), 'preserve retained control/documentation\n');
  const publicRecord = { sshAccess: { endpoints: { guest: {
    owner: { kind: 'vm', id: 'guest' }, aliases: ['c1n1'], host: '192.0.2.10', user: 'debian' } } } };
  // Native builds differ in ~ expansion; never include real user configuration.
  const loader = readFileSync(new URL('../installation.envrc', import.meta.url), 'utf8')
    .replace('Include ~/.ssh/config', '# User configuration omitted in this fixture');
  const projections = loader.slice(loader.indexOf('base_public_paths()'), loader.indexOf('# A failing .envrc'));
  const refresh = `${projections}\nbase_public_paths && base_public_ssh && base_public_trust`;
  writeFileSync(env.VALUES, JSON.stringify(publicRecord));
  const knownHosts = join(projectionRoot, 'known_hosts');
  const trust = 'retained.example ssh-ed25519 AAAA retained trust\n';
  writeFileSync(knownHosts, trust);
  const validProjection = run(refresh);
  assert.equal(validProjection.status, 0, validProjection.stderr);
  const rootConfig = readFileSync(join(projectionRoot, 'ssh.config'), 'utf8');
  assert.match(rootConfig, /StrictHostKeyChecking accept-new/);
  assert.ok(rootConfig.includes(`UserKnownHostsFile "${knownHosts}"`));
  assert.doesNotMatch(rootConfig, /IdentityFile|IdentitiesOnly|HostKeyAlgorithms|GlobalKnownHostsFile/);
  const rootEffective = (selected, host = 'c1n1', options = []) => spawnSync('ssh',
    ['-G', ...options, '-F', join(projectionRoot, 'ssh.config'), host], {
      env: { ...process.env, BARTL_SSH_CONFIG: selected }, encoding: 'utf8' });
  const selectedRoot = rootEffective(join(projectionRoot, 'ssh.config'));
  assert.equal(selectedRoot.status, 0, selectedRoot.stderr);
  assert.match(selectedRoot.stdout, /hostname 192.0.2.10/);
  assert.match(selectedRoot.stdout, /stricthostkeychecking accept-new/);
  assert.ok(selectedRoot.stdout.includes(`userknownhostsfile ${knownHosts}`));
  const ordinaryHost = rootEffective(join(projectionRoot, 'ssh.config'), 'git.example.invalid');
  assert.ok(ordinaryHost.stdout.includes(`userknownhostsfile ${knownHosts}`), 'common trust applies beyond VM aliases');
  const overridden = rootEffective(join(projectionRoot, 'ssh.config'), 'c1n1',
    ['-i', env.SSH_PRIVATE_KEY_FILE, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'UserKnownHostsFile=/explicit/trust']);
  assert.match(overridden.stdout, /^stricthostkeychecking true$/m);
  assert.match(overridden.stdout, /^userknownhostsfile \/explicit\/trust$/m);
  assert.ok(overridden.stdout.includes(`identityfile ${env.SSH_PRIVATE_KEY_FILE}`));
  const explicit = rootEffective('/another-installation/ssh.config');
  assert.match(explicit.stdout, /hostname 192.0.2.10|stricthostkeychecking accept-new/,
    'explicit native config does not depend on BARTL_SSH_CONFIG');
  const unknown = rootEffective('', 'c2n3');
  assert.match(unknown.stdout, /^hostname installation-alias-unavailable\.invalid$/m);
  assert.match(unknown.stdout, /^proxycommand \/usr\/bin\/false$/m);
  assert.equal(existsSync(join(projectionRoot, 'guest/ssh.config')), false);
  assert.equal(existsSync(join(projectionRoot, 'administrator.pub')), false);
  assert.equal(run(refresh).status, 0);
  assert.equal(readFileSync(knownHosts, 'utf8'), trust, 'reload preserves native SSH trust byte-for-byte');
  // Even before provisioning records an endpoint, root trust defaults exist.
  writeFileSync(env.VALUES, '{}');
  assert.equal(run(refresh).status, 0);
  assert.ok(rootEffective(join(projectionRoot, 'ssh.config'), 'provider.example.invalid').stdout.includes(`userknownhostsfile ${knownHosts}`));
  assert.equal(readFileSync(knownHosts, 'utf8'), trust);
  writeFileSync(env.VALUES, JSON.stringify(publicRecord));
  assert.equal(run(refresh).status, 0);
  const independent = structuredClone(publicRecord);
  independent.sshAccess.endpoints.guest.privateKeyFile = env.SSH_PRIVATE_KEY_FILE;
  writeFileSync(env.VALUES, JSON.stringify(independent));
  assert.equal(run(refresh).status, 0);
  const independentEffective = rootEffective(join(projectionRoot, 'ssh.config'));
  assert.ok(independentEffective.stdout.includes(`identityfile ${env.SSH_PRIVATE_KEY_FILE}`));
  assert.match(independentEffective.stdout, /^identitiesonly yes$/m);
  writeFileSync(env.VALUES, JSON.stringify(publicRecord));
  assert.equal(run(refresh).status, 0);
  const protectedFiles = ['.envrc', '.gitignore', 'README.md', 'AGENTS.md', '.git/config', 'ssh.config', 'known_hosts'];
  const snapshots = new Map(protectedFiles.map(file => [file, readFileSync(join(projectionRoot, file), 'utf8')]));
  const badDestinations = [
    ...['.envrc', 'installation.yaml', '.git/config', 'nested/.envrc', 'ssh.config', '.gitignore', 'README.md', 'AGENTS.md',
      'INSTALLATION.YAML', '.ENVRC', '.GIT/config', '.GITIGNORE', 'readme.MD', 'agents.MD', 'SSH.CONFIG',
      'known_hosts', 'KNOWN_HOSTS', 'known_hosts/child', 'SSH.CONFIG/child'].map(path =>
      [path, record => { record.certificateAuthorities = { ca: { certificates: 'unused', files: [path] } }; }]),
    ...['ssh.config', 'known_hosts', 'KNOWN_HOSTS/child'].map(path =>
      [`protected ${path}`, record => { record.protectedInputs = { input: { destination: { file: path } } }; }]),
    ['private identity', record => { record.sshAccess.endpoints.guest.privateKeyFile = knownHosts; }],
    ['private/config', record => { record.sshAccess.endpoints.guest.privateKeyFile = join(projectionRoot, 'ssh.config'); }],
    ['null private key', record => { record.sshAccess.endpoints.guest.privateKeyFile = null; }],
    ['null port', record => { record.sshAccess.endpoints.guest.port = null; }],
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
  linked.certificateAuthorities = { ca: { certificates: 'unused', files: ['linked/config'] } };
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
    assert.doesNotMatch(document, /GlobalKnownHostsFile|HostKeyAlgorithms|SSH_HOST_KEYS|SSH_KNOWN_HOSTS_FILE|PVE_HOST_KEYS|PVE_KNOWN_HOSTS_FILE/);
    assert.doesNotMatch(document, /retain-verified-guest-ssh-inputs/);
    assert.match(document, /TOFU/);
    assert.doesNotMatch(document, /ssh-keygen -lf \/etc\/ssh\/ssh_host_|console observation|fingerprint obtained through|obtain its SSH fingerprint/i);
  }
  // Exercise the native removal guards and YAML edits, with no provider access.
  const validateInstallation = process.env.BARTL_VALIDATOR
    ? (await import(pathToFileURL(process.env.BARTL_VALIDATOR).href)).validateInstallation : null;
  if (process.env.BARTL_VALIDATOR) assert.equal(typeof validateInstallation, 'function', 'BARTL_VALIDATOR must export validateInstallation');
  const removalFixture = () => {
    const record = {
      schemaVersion: 1, customer: 'acme', installation: 'removal',
      providers: { cloud: { type: 'hetzner', scope: { project: 'fixture' }, credentials: { environment: 'HCLOUD_TOKEN' } } },
      vms: {}, clusters: {}, services: { app: {} },
      packages: { app: { chart: 'oci://ghcr.io/example/app', version: '1.0.0', chartSha256: 'a'.repeat(64) } },
      deployments: {}, protectedInputs: {}, storage: {}, tls: {},
      sshAccess: { endpoints: {} },
    };
    for (const n of [1, 2]) {
      record.vms[`vm-${n}`] = { provider: 'cloud', ownership: 'managed',
        configuration: { name: `acme-c${n}n1`, serverType: 'cpx32', location: 'hel1', image: 'debian-13' } };
      record.clusters[`cluster-${n}`] = { management: 'self-managed', ownership: 'managed',
        nodes: { [`vm-${n}`]: { role: 'server' } }, configuration: { distribution: 'k3s' } };
      record.deployments[`app-${n}`] = { instance: 'app', package: 'app', cluster: `cluster-${n}`, namespace: 'app', release: 'app' };
      record.sshAccess.endpoints[`guest-${n}`] = { owner: { kind: 'vm', id: `vm-${n}` }, aliases: [`c${n}n1`],
        host: `192.0.2.${n}`, user: 'root' };
      record.protectedInputs[`input-${n}`] = { owner: { kind: 'cluster', id: `cluster-${n}` }, purpose: 'fixture',
        credential: { environment: `FIXTURE_${n}` }, consumers: [{ kind: 'deployment', id: `app-${n}` }] };
      record.storage[`state-${n}`] = { deployment: `app-${n}`, name: 'state', size: '1Gi', accessModes: ['ReadWriteOnce'] };
      record.tls[`issuer-${n}`] = { cluster: `cluster-${n}`,
        issuer: { name: 'issuer', server: 'https://acme.example/directory', accountSecret: 'account', dnsZones: ['example.org'] },
        webhook: { provider: 'hostingde', release: 'webhook', namespace: 'cert-manager', chart: 'cert-manager-lego-webhook',
          repository: 'https://yxwuxuanl.github.io/cert-manager-lego-webhook/', version: '1.6.2',
          groupName: 'lego.dns-solver', solverName: 'lego-solver', credentialSecret: 'dns-token', credentialKeys: { apiKey: 'HOSTINGDE_API_KEY' } } };
    }
    record.protectedInputs.shared = { owner: { kind: 'provider', id: 'cloud' }, purpose: 'shared',
      credential: { environment: 'SHARED_FIXTURE' }, consumers: [{ kind: 'vm', id: 'vm-1' }, { kind: 'vm', id: 'vm-2' }] };
    record.protectedInputs['only-retiring-consumer'] = { owner: { kind: 'service', id: 'app' }, purpose: 'retained owner',
      credential: { environment: 'RETAINED_FIXTURE' }, consumers: [{ kind: 'deployment', id: 'app-1' }] };
    return record;
  };
  const validRemoval = record => {
    if (validateInstallation) assert.deepEqual(validateInstallation(record), { valid: true, errors: [] }, JSON.stringify(record));
  };
  const removalValues = join(temporary, 'removal.yaml');
  const providerLog = join(temporary, 'provider-deleted');
  const removalEnv = { ...process.env, VALUES: removalValues, CLUSTER_ID: 'cluster-1', VM_ID: 'vm-1', WORK_DIR: temporary };
  const runRemoval = script => spawnSync('bash', ['-c', script], { env: removalEnv, encoding: 'utf8' });
  for (const provider of ['hetzner', 'proxmox']) {
    const removal = readFileSync(new URL(`../docs/${provider}.md`, import.meta.url), 'utf8').split('## Remove the selected cluster\n')[1];
    const nativeBlocks = [...removal.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
    const guard = nativeBlocks.find(block => block.includes('# Guard the selected removal scope'));
    const cleanupBlock = nativeBlocks.find(block => block.includes("yq -i '"));
    const cleanup = cleanupBlock.slice(cleanupBlock.indexOf("yq -i '"));
    assert.ok(guard && cleanup);
    assert.ok(removal.indexOf('# Guard the selected removal scope') < removal.indexOf(provider === 'hetzner' ? 'hcloud server delete' : 'qm shutdown'),
      `${provider}: guard precedes destructive provider operations`);
    const original = removalFixture();
    validRemoval(original);
    if (provider === 'hetzner') {
      const mockProvider = `hcloud() {
        case "$1 $2" in
          "server delete"|"firewall delete") printf '%s\\n' "$1" >> '${providerLog}' ;;
          "server list") case "$ABSENCE" in failed-query) return 9 ;; still-present) printf '[{"id":101}]' ;; *) printf '[]' ;; esac ;;
          "primary-ip list"|"firewall list") printf '[]' ;;
          *) return 99 ;;
        esac
      }\n`;
      for (const absence of ['failed-query', 'still-present', 'confirmed']) {
        const source = JSON.stringify(original);
        writeFileSync(removalValues, source);
        const result = runRemoval(`${mockProvider}\nexport ID=101 IPV4_ID=102 IPV6_ID=103 FIREWALL_ID=104 ABSENCE=${absence}\n${guard}\n${cleanupBlock}`);
        if (absence === 'confirmed') {
          assert.equal(result.status, 0, `${result.stderr}\n${readFileSync(removalValues, 'utf8')}`);
          validRemoval(yaml(removalValues));
        } else {
          assert.notEqual(result.status, 0, `${absence}: no cleanup without confirmed absence`);
          assert.equal(readFileSync(removalValues, 'utf8'), source);
        }
      }
    }
    for (const invalidScope of ['external-vm', 'external-cluster', 'multiple-nodes', 'other-cluster-membership']) {
      const selected = structuredClone(original);
      if (invalidScope === 'external-vm') selected.vms['vm-1'].ownership = 'external';
      if (invalidScope === 'external-cluster') selected.clusters['cluster-1'].ownership = 'external';
      if (invalidScope === 'multiple-nodes') selected.clusters['cluster-1'].nodes['vm-2'] = { role: 'agent' };
      if (invalidScope === 'other-cluster-membership') selected.clusters['cluster-2'].nodes['vm-1'] = { role: 'agent' };
      writeFileSync(removalValues, JSON.stringify(selected));
      rmSync(providerLog, { force: true });
      assert.notEqual(runRemoval(`${guard}\nprintf deleted > '${providerLog}'`).status, 0, invalidScope);
      assert.equal(existsSync(providerLog), false);
    }
    for (const owner of [{ kind: 'cluster', id: 'cluster-1' }, { kind: 'vm', id: 'vm-1' }, { kind: 'deployment', id: 'app-1' }]) {
      for (const consumer of [{ kind: 'cluster', id: 'cluster-2' }, { kind: 'deployment', id: 'app-2' }, { kind: 'provider', id: 'cloud' }, { kind: 'service', id: 'app' }]) {
        const shared = structuredClone(original);
        shared.protectedInputs['input-1'].owner = owner;
        shared.protectedInputs['input-1'].consumers.push(consumer);
        validRemoval(shared);
        const source = JSON.stringify(shared);
        writeFileSync(removalValues, source);
        rmSync(providerLog, { force: true });
        const blocked = runRemoval(`${guard}\nprintf deleted > '${providerLog}'\n${cleanup}`);
        assert.notEqual(blocked.status, 0, `${provider}: surviving consumer blocks removal`);
        assert.equal(existsSync(providerLog), false, 'guard stops before mocked provider deletion');
        assert.equal(readFileSync(removalValues, 'utf8'), source, 'blocked removal leaves inventory untouched');
      }
    }
    for (const mode of ['ordinary', 'no-consumers', 'already-removed-deployments']) {
      const selected = structuredClone(original);
      if (mode === 'no-consumers') delete selected.protectedInputs['input-1'].consumers;
      if (mode === 'already-removed-deployments') {
        delete selected.deployments['app-1'];
        delete selected.storage['state-1'];
        delete selected.protectedInputs['input-1'].consumers;
        delete selected.protectedInputs['only-retiring-consumer'].consumers;
      }
      validRemoval(selected);
      writeFileSync(removalValues, JSON.stringify(selected));
      const result = runRemoval(`${guard}\n${cleanup}`);
      assert.equal(result.status, 0, `${provider}/${mode}: ${result.stderr}`);
      const after = yaml(removalValues);
      validRemoval(after);
      for (const [section, key] of [['clusters', 'cluster-1'], ['vms', 'vm-1'], ['deployments', 'app-1'],
        ['protectedInputs', 'input-1'], ['storage', 'state-1'], ['tls', 'issuer-1']]) assert.equal(after[section]?.[key], undefined);
      assert.equal(after.sshAccess.endpoints['guest-1'], undefined);
      for (const [section, key] of [['clusters', 'cluster-2'], ['vms', 'vm-2'], ['deployments', 'app-2'],
        ['protectedInputs', 'input-2'], ['storage', 'state-2'], ['tls', 'issuer-2']]) assert.deepEqual(after[section][key], selected[section][key]);
      assert.deepEqual(after.sshAccess.endpoints['guest-2'], selected.sshAccess.endpoints['guest-2']);
      assert.deepEqual(after.providers, selected.providers);
      assert.deepEqual(after.services, selected.services);
      assert.deepEqual(after.protectedInputs.shared.consumers, [{ kind: 'vm', id: 'vm-2' }]);
      assert.equal(after.protectedInputs['only-retiring-consumer'].consumers, undefined, 'omit empty consumer list, retain its owner and credential');
    }
    const recovery = removalFixture();
    recovery.operations = { recovery: { points: { app: {
      selected: { deployment: 'app-1', snapshot: 'selected-snapshot' },
      unselected: { deployment: 'app-1', snapshot: 'unselected-snapshot' },
      target: { deployment: 'app-2', snapshot: 'target-snapshot' },
    } } } };
    validRemoval(recovery);
    removalEnv.CLUSTER_ID = 'cluster-2';
    removalEnv.VM_ID = 'vm-2';
    writeFileSync(removalValues, JSON.stringify(recovery));
    const targetFirst = runRemoval(`${guard}\n${cleanup}`);
    assert.equal(targetFirst.status, 0, `${provider}: target-only removal: ${targetFirst.stderr}`);
    const sourceStillLive = yaml(removalValues);
    validRemoval(sourceStillLive);
    assert.deepEqual(sourceStillLive.operations.recovery.points.app, {
      selected: recovery.operations.recovery.points.app.selected,
      unselected: recovery.operations.recovery.points.app.unselected,
    });
    removalEnv.CLUSTER_ID = 'cluster-1';
    removalEnv.VM_ID = 'vm-1';
    assert.equal(runRemoval(`${guard}\n${cleanup}`).status, 0, `${provider}: final source removal`);
    const removed = yaml(removalValues);
    validRemoval(removed);
    assert.equal(removed.operations, undefined, 'omit empty recovery selections without archiving removed resources');
    assert.deepEqual(removed.clusters ?? {}, {});
    assert.deepEqual(removed.vms ?? {}, {});
    // Removing only the source preserves the target's selected input.
    writeFileSync(removalValues, JSON.stringify(recovery));
    assert.equal(runRemoval(`${guard}\n${cleanup}`).status, 0, `${provider}: source-only removal`);
    const targetStillLive = yaml(removalValues);
    validRemoval(targetStillLive);
    assert.deepEqual(targetStillLive.operations.recovery.points.app, {
      target: recovery.operations.recovery.points.app.target,
    });
    // B's literal source IDs are prefixes of C's replacement IDs. A remains independent.
    const prefixed = removalFixture();
    prefixed.vms['vm-10'] = structuredClone(prefixed.vms['vm-1']);
    prefixed.vms['vm-10'].configuration.name = 'acme-c10n1';
    prefixed.clusters['cluster-10'] = structuredClone(prefixed.clusters['cluster-1']);
    prefixed.clusters['cluster-10'].nodes = { 'vm-10': { role: 'server' } };
    prefixed.sshAccess.endpoints['guest-10'] = {
      ...structuredClone(prefixed.sshAccess.endpoints['guest-1']),
      owner: { kind: 'vm', id: 'vm-10' }, aliases: ['c10n1'], host: '192.0.2.10',
    };
    prefixed.tls['issuer-10'] = { ...structuredClone(prefixed.tls['issuer-1']), cluster: 'cluster-10' };
    delete prefixed.deployments['app-1'];
    prefixed.storage['state-1'].deployment = 'keycloak';
    prefixed.storage['state-1'].name = 'extra-state';
    prefixed.protectedInputs['input-1'].consumers = [{ kind: 'deployment', id: 'keycloak' }];
    prefixed.protectedInputs['only-retiring-consumer'].consumers = [{ kind: 'deployment', id: 'keycloak' }];
    prefixed.operations = { deployments: {}, recovery: { points: {} } };
    const sourceTargets = [
      ['keycloak', 'keycloak-replacement'], ['forgejo', 'forgejo-replacement'], ['paperless', 'paperless-replacement'],
    ];
    for (const [source, target] of sourceTargets) {
      prefixed.services[source] = {};
      prefixed.deployments[source] = {
        instance: source, package: 'app', cluster: 'cluster-1', namespace: source, release: source,
      };
      prefixed.deployments[target] = {
        ...structuredClone(prefixed.deployments[source]), cluster: 'cluster-10',
      };
      for (const id of [source, target]) {
        prefixed.operations.deployments[id] = { maintenance: true };
        prefixed.storage[id] = { deployment: id, name: 'state', size: '1Gi', accessModes: ['ReadWriteOnce'] };
        prefixed.protectedInputs[id] = {
          owner: { kind: 'deployment', id }, purpose: 'deployment-owned fixture',
          credential: { environment: 'FIXTURE' }, consumers: [{ kind: 'deployment', id }],
        };
      }
      prefixed.operations.recovery.points[source] = {
        selected: { deployment: source, snapshot: 'unselected-prefix-snapshot' },
        'selected-long': { deployment: source, snapshot: 'selected-snapshot' },
        target: { deployment: target, snapshot: 'target-snapshot' },
      };
    }
    prefixed.protectedInputs['input-10'] = {
      ...structuredClone(prefixed.protectedInputs['input-1']),
      owner: { kind: 'cluster', id: 'cluster-10' }, consumers: [{ kind: 'deployment', id: 'keycloak-replacement' }],
    };
    prefixed.protectedInputs['vm-owned-b'] = {
      purpose: 'VM-owned fixture', credential: { environment: 'FIXTURE' }, owner: { kind: 'vm', id: 'vm-1' },
    };
    prefixed.protectedInputs['vm-owned-c'] = {
      ...structuredClone(prefixed.protectedInputs['vm-owned-b']), owner: { kind: 'vm', id: 'vm-10' },
    };
    prefixed.protectedInputs.shared.consumers = [
      { kind: 'vm', id: 'vm-1' }, { kind: 'vm', id: 'vm-10' }, { kind: 'vm', id: 'vm-2' },
      { kind: 'cluster', id: 'cluster-1' }, { kind: 'cluster', id: 'cluster-10' },
      { kind: 'deployment', id: 'keycloak' }, { kind: 'deployment', id: 'keycloak-replacement' },
      { kind: 'service', id: 'keycloak' },
    ];
    // Same ID but a different kind is not a retiring deployment owner or consumer.
    prefixed.protectedInputs['service-owned'] = {
      purpose: 'service-owned fixture', credential: { environment: 'FIXTURE' },
      owner: { kind: 'service', id: 'keycloak' }, consumers: [
        { kind: 'deployment', id: 'keycloak-replacement' }, { kind: 'service', id: 'keycloak' },
      ],
    };
    validRemoval(prefixed);
    for (const [cluster, vm, owner, consumer] of [
      ['cluster-10', 'vm-10', { kind: 'vm', id: 'vm-10' }, { kind: 'vm', id: 'vm-1' }],
      ['cluster-10', 'vm-10', { kind: 'cluster', id: 'cluster-10' }, { kind: 'cluster', id: 'cluster-1' }],
      ['cluster-10', 'vm-10', { kind: 'deployment', id: 'keycloak-replacement' }, { kind: 'deployment', id: 'keycloak' }],
      ['cluster-1', 'vm-1', { kind: 'deployment', id: 'keycloak' }, { kind: 'deployment', id: 'keycloak-replacement' }],
      ['cluster-1', 'vm-1', { kind: 'deployment', id: 'keycloak' }, { kind: 'service', id: 'keycloak' }],
    ]) {
      const shared = structuredClone(prefixed);
      shared.protectedInputs.collision = { owner, consumers: [consumer], purpose: 'shared-prefix fixture',
        credential: { environment: 'FIXTURE' } };
      validRemoval(shared);
      removalEnv.CLUSTER_ID = cluster;
      removalEnv.VM_ID = vm;
      const before = JSON.stringify(shared);
      writeFileSync(removalValues, before);
      rmSync(providerLog, { force: true });
      assert.notEqual(runRemoval(`${guard}\nprintf deleted > '${providerLog}'\n${cleanup}`).status, 0,
        `${provider}: exact owner/consumer tuple must block surviving prefix consumer`);
      assert.equal(existsSync(providerLog), false);
      assert.equal(readFileSync(removalValues, 'utf8'), before);
    }
    writeFileSync(removalValues, JSON.stringify(prefixed));
    for (const [stage, cluster, vm] of [['C', 'cluster-10', 'vm-10'], ['B', 'cluster-1', 'vm-1'], ['A', 'cluster-2', 'vm-2']]) {
      removalEnv.CLUSTER_ID = cluster;
      removalEnv.VM_ID = vm;
      const result = runRemoval(`${guard}\n${cleanup}`);
      assert.equal(result.status, 0, `${provider}: C -> B -> A, ${stage}: ${result.stderr}`);
      const after = yaml(removalValues);
      validRemoval(after);
      if (stage === 'C') {
        for (const [section, keys] of [
          ['clusters', ['cluster-1', 'cluster-2']], ['vms', ['vm-1', 'vm-2']],
          ['deployments', ['keycloak', 'forgejo', 'paperless', 'app-2']],
          ['storage', ['keycloak', 'forgejo', 'paperless', 'state-1', 'state-2']],
          ['tls', ['issuer-1', 'issuer-2']], ['protectedInputs', ['keycloak', 'forgejo', 'paperless', 'input-1', 'vm-owned-b']],
        ]) for (const key of keys) {
          assert.equal(JSON.stringify(after[section][key]), JSON.stringify(prefixed[section][key]),
            `${provider}: ${section}.${key} remains byte-for-byte identical`);
        }
        assert.deepEqual(after.sshAccess.endpoints['guest-1'], prefixed.sshAccess.endpoints['guest-1']);
        assert.equal(after.sshAccess.endpoints['guest-10'], undefined);
        for (const [source, target] of sourceTargets) {
          assert.equal(after.operations.recovery.points[source].target, undefined);
          assert.deepEqual(after.operations.recovery.points[source], {
            selected: prefixed.operations.recovery.points[source].selected,
            'selected-long': prefixed.operations.recovery.points[source]['selected-long'],
          });
          assert.deepEqual(after.operations.deployments[source], prefixed.operations.deployments[source]);
          for (const section of ['deployments', 'storage', 'protectedInputs']) assert.equal(after[section][target], undefined);
          assert.equal(after.operations.deployments[target], undefined);
        }
        assert.equal(after.protectedInputs['input-10'], undefined);
        assert.equal(after.protectedInputs['vm-owned-c'], undefined);
        assert.deepEqual(after.protectedInputs.shared.consumers, prefixed.protectedInputs.shared.consumers.filter(
          ref => !['vm-10', 'cluster-10', 'keycloak-replacement'].includes(ref.id)));
        assert.deepEqual(after.protectedInputs['service-owned'].consumers, [{ kind: 'service', id: 'keycloak' }]);
      } else {
        for (const [source] of sourceTargets) {
          assert.equal(after.operations?.recovery?.points?.[source], undefined,
            `${provider}: remove points for the exact retired deployment, without a historical snapshot`);
        }
        assert.ok(after.protectedInputs['service-owned'], 'same ID, different owner kind survives');
      }
    }
    const allRemoved = yaml(removalValues);
    assert.deepEqual(allRemoved.clusters ?? {}, {});
    assert.deepEqual(allRemoved.vms ?? {}, {});
    removalEnv.CLUSTER_ID = 'cluster-1';
    removalEnv.VM_ID = 'vm-1';
    if (validateInstallation) {
      // The opt-in shared validator rejects each dangling reference omitted by the old recipe.
      for (const path of ['ssh', 'owner', 'consumer', 'storage', 'tls']) {
        const dangling = removalFixture();
        delete dangling.clusters['cluster-1'];
        delete dangling.vms['vm-1'];
        delete dangling.deployments['app-1'];
        dangling.sshAccess.endpoints = path === 'ssh' ? { selected: original.sshAccess.endpoints['guest-1'] } : {};
        dangling.protectedInputs = path === 'owner' ? { selected: { ...original.protectedInputs['input-1'], consumers: undefined } }
          : path === 'consumer' ? { selected: original.protectedInputs.shared } : {};
        dangling.storage = path === 'storage' ? { selected: original.storage['state-1'] } : {};
        dangling.tls = path === 'tls' ? { selected: original.tls['issuer-1'] } : {};
        const result = validateInstallation(dangling);
        assert.equal(result.valid, false, `${path}: dangling reference rejected`);
        assert.ok(result.errors.some(error => error.kind === 'semantic'), JSON.stringify(result.errors));
      }
    }
  }
  console.log(validateInstallation
    ? 'PASS: native removal checks and central validator integration.'
    : 'SKIP: central validator integration (set BARTL_VALIDATOR to its absolute validate-installation.mjs path); native removal checks passed.');
  console.log('PASS: typed inventory derives native DNS01 issuer/webhook and PVC inputs; missing selections stop reconstruction.');
} finally { rmSync(temporary, { recursive: true, force: true }); }
