import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import https from 'node:https';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';

// Synthetic credentials and a local TLS API only; no live infrastructure or real keyring access.
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'base-profiles-')));
const installation = path.join(temporary, 'customer installation');
const bin = path.join(temporary, 'bin');
const personal = path.join(temporary, 'personal.json');
// Native target/authentication inputs are isolated, not all tool preferences.
const targetInputs = {
  HCLOUD_TOKEN: 'SYNTHETIC-PERSONAL-PROVIDER-TOKEN', HCLOUD_CONTEXT: 'personal',
  HCLOUD_ENDPOINT: 'http://127.0.0.1:1/personal', HETZNER_ENDPOINT: 'http://127.0.0.1:1/personal',
  HCLOUD_DEFAULT_SSH_KEYS: 'personal-key',
  HELM_KUBEAPISERVER: 'https://127.0.0.1:1/personal', HELM_KUBECAFILE: '/personal/ca',
  HELM_KUBEASGROUPS: 'personal-group', HELM_KUBEASUSER: 'personal-user',
  HELM_KUBECONTEXT: 'personal', HELM_KUBETOKEN: 'SYNTHETIC-PERSONAL-HELM-TOKEN',
  HELM_KUBEINSECURE_SKIP_TLS_VERIFY: 'true', HELM_KUBETLS_SERVER_NAME: 'personal.invalid',
  HELM_NAMESPACE: 'personal', HELM_DRIVER: 'sql',
  HELM_DRIVER_SQL_CONNECTION_STRING: 'postgresql://personal.invalid/helm',
  KUBERNETES_MASTER: 'https://127.0.0.1:1/personal',
  KUBERNETES_SERVICE_HOST: '127.0.0.1', KUBERNETES_SERVICE_PORT: '1', POD_NAMESPACE: 'personal',
  KUBERC: path.join(temporary, 'personal-kuberc'),
};
const operationInputs = {
  HELM_MAX_HISTORY: '17', HELM_BURST_LIMIT: '73', HELM_QPS: '23', HELM_DEBUG: 'false',
  HCLOUD_POLL_INTERVAL: '750ms', HCLOUD_QUIET: 'true',
  HELM_REGISTRY_CONFIG: path.join(temporary, 'registry.json'),
  GIT_SSH_COMMAND: 'ssh -i /explicit/client-key -o StrictHostKeyChecking=yes',
};
const environment = { ...process.env, DIRENV_CONFIG: path.join(temporary, 'config'),
  XDG_DATA_HOME: path.join(temporary, 'data'), TMPDIR: `${temporary}/`,
  KUBECONFIG: personal, PASSWORD_STORE_DIR: '/personal/store',
  GNUPGHOME: '/synthetic/inherited/keyring', PATH: `${bin}:${process.env.PATH}`,
  SSH_AUTH_SOCK: path.join(temporary, 'authorized-agent.socket'),
  ACME_PROVIDER_TOKEN: 'SYNTHETIC-NAMED-PROVIDER-TOKEN',
  token: 'SYNTHETIC-LOWERCASE-PROVIDER-TOKEN',
  HCLOUD_CONFIG: path.join(temporary, 'personal-hcloud.toml'), KUBECTL_KUBERC: 'true',
  ...targetInputs, ...operationInputs };
for (const key of Object.keys(environment)) if (key.startsWith('DIRENV_') && key !== 'DIRENV_CONFIG') delete environment[key];
delete environment.BARTL_SHELL_SESSION;
for (const key of ['kind', 'reference', 'credential']) delete environment[key];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
function command(program, args, cwd = temporary) {
  const result = spawnSync(program, args, { cwd, env: environment, encoding: 'utf8' });
  assert.equal(result.status, 0, `${program}: ${result.stderr}`);
  return result.stdout;
}
async function selector(directory, content) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, '.envrc'), content);
  command('direnv', ['allow', directory]);
}
const terminals = [];
const gcChildren = [];
let api;
function terminal(withSession = true) {
  const child = spawn('bash', ['--noprofile', '--rcfile', path.join(temporary, 'bashrc'), '-i'], { cwd: temporary,
    env: { ...environment, TEST_WITH_SESSION: withSession ? '1' : '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = readline.createInterface({ input: child.stdout });
  let pending;
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics += data; });
  output.on('line', line => {
    if (line.startsWith('__RESULT__')) { const resolve = pending; pending = undefined; resolve(JSON.parse(line.slice(10))); }
  });
  child.on('exit', code => { if (pending) throw new Error(`terminal exited ${code}: ${diagnostics}`); });
  const result = {
    async run(script) {
      assert.equal(pending, undefined);
      // direnv's watch timestamps have one-second resolution.
      if (script.includes('direnv reload')) await new Promise(resolve => setTimeout(resolve, 1100));
      const answer = new Promise(resolve => { pending = resolve; });
      child.stdin.write(`${script}\n${quote(process.execPath)} -e 'console.log("__RESULT__"+JSON.stringify(process.env))'\n`);
      return answer;
    },
    async enter(directory) { return this.run(`cd ${quote(directory)}`); },
    diagnostics: () => diagnostics,
    close() { child.stdin.end('exit\n'); output.close(); },
  };
  terminals.push(result);
  return result;
}
const record = {
  schemaVersion: 1, customer: 'sample', installation: 'production', dns: { root: 'example.invalid' },
  credentials: { passStore: 'protected-store' },
  clusters: {}, services: { restic: {} },
  packages: { restic: { version: '0.3.0', chart: 'oci://example.invalid/restic' } },
  deployments: { restic: { instance: 'restic', cluster: 'a', namespace: 'backup', release: 'backup', package: 'restic' } },
};
let publicCA;
function access(id) {
  return { certificateAuthorityData: publicCA, interactiveMode: id === 'a' ? 'Never' : 'IfAvailable' };
}
async function writeRecord() { await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record)); }
async function resetAccess() {
  record.clusters.a.kubeconfig = { context: 'sample-production-a', access: access('a'),
    credential: { passEntry: 'clusters/a/exec' } };
  record.clusters.a.observed.api.endpoint = 'https://a.example.invalid:6443';
  await writeRecord();
}
async function config(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
try {
  await fs.mkdir(bin, { recursive: true });
  // Prepare shell startup once; operation below is ordinary cd/native commands.
  // Global Bash startup may replace PATH (notably Nix); keep synthetic tools authoritative.
  await fs.writeFile(path.join(temporary, 'bashrc'), `export PATH=${quote(environment.PATH)}\nif [ "$TEST_WITH_SESSION" = 1 ]; then export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"; fi\neval "$(direnv hook bash)"\n`);
  // Synthetic TLS identity; never touch a real keyring or authorized SSH agent.
  publicCA = Buffer.from(command('openssl', ['req', '-x509', '-newkey', 'rsa:2048',
    '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-days', '1', '-keyout', path.join(temporary, 'api.key')])).toString('base64');
  await fs.writeFile(environment.KUBERC, JSON.stringify({
    apiVersion: 'kubectl.config.k8s.io/v1beta1', kind: 'Preference',
    defaults: [{ command: 'get', options: [{ name: 'server', default: 'https://127.0.0.1:1/personal' }] }],
  }));
  await fs.writeFile(environment.HCLOUD_CONFIG, 'active_context = "personal"\n[[contexts]]\nname = "personal"\ntoken = "SYNTHETIC-CONFIG-PROVIDER-TOKEN"\n');
  await fs.writeFile(personal, JSON.stringify({ apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'personal', cluster: { server: 'https://personal.example.invalid:6443',
      'certificate-authority-data': publicCA } }],
    contexts: [{ name: 'personal', context: { cluster: 'personal' } }], users: [],
    'current-context': 'personal' }));
  assert.equal(JSON.parse(command('kubectl', ['config', 'view', '--minify', '-o', 'json']))['current-context'], 'personal');
  await fs.mkdir(path.join(temporary, 'protected-store'));
  await fs.writeFile(path.join(bin, 'pass'), `#!/bin/sh
[ "$PASSWORD_STORE_DIR" = ${quote(path.join(temporary, 'protected-store'))} ] || exit 91
[ "$GNUPGHOME" = /synthetic/inherited/keyring ] || exit 92
[ "$1" = show ] || exit 93
printf '%s\\n' "$2" >> ${quote(path.join(temporary, 'pass-entries'))}
[ ! -e ${quote(path.join(temporary, 'deny'))} ] || exit 94
case "$2" in
  providers/a/token|providers/b/token)
    [ ! -e ${quote(path.join(temporary, 'deny-provider'))} ] || exit 96
    printf 'SYNTHETIC-%s\\n' "$2"; exit ;;
  clusters/a/exec|clusters/b/exec) ;;
  *) exit 95 ;;
esac
printf '%s\\n' '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"SYNTHETIC-NEVER-WRITE-THIS-TOKEN"}}'
`, { mode: 0o755 });
  const withoutPass = path.join(temporary, 'tools-without-pass');
  await fs.mkdir(withoutPass);
  for (const program of ['bash', 'direnv', 'yq', 'jq', 'openssl', 'shasum', 'id', 'mkdir',
    'chmod', 'dirname', 'cat', 'rm', 'rmdir', 'mktemp', 'mv', 'grep', 'sed', 'tr', 'sort', 'date', 'kubectl']) {
    const executable = command('bash', ['-c', `command -v ${program}`]).trim();
    await fs.symlink(executable, path.join(withoutPass, program));
  }
  assert.notEqual(spawnSync(path.join(withoutPass, 'bash'), ['-c', 'command -v pass'], {
    env: { ...environment, PATH: withoutPass } }).status, 0, 'missing-pass fixture has no ambient pass fallback');
  // Native builds differ in ~ expansion; never include the operator's real config.
  const loader = (await fs.readFile(new URL('../installation.envrc', import.meta.url), 'utf8'))
    .replace('Include ~/.ssh/config', '# User configuration omitted in this fixture');
  await selector(installation, loader);
  record.sshAccess = { endpoints: { guest: { owner: { kind: 'vm', id: 'guest' },
    aliases: ['c1n1'], host: '192.0.2.10', user: 'operator' } } };
  record.providers = {};
  record.vms = {};
  for (const id of ['a', 'b']) {
    record.providers[id] = { type: 'hetzner', scope: { project: `project-${id}` },
      credentials: { passEntry: `providers/${id}/token` } };
    record.vms[id] = { provider: id, configuration: { name: `guest-${id}`, location: 'hel1', serverType: 'cpx32' } };
    record.clusters[id] = { management: 'self-managed', nodes: { [id]: { role: 'server' } },
      kubeconfig: { access: access(id), context: `sample-production-${id}`, credential: { passEntry: `clusters/${id}/exec` } },
      observed: { api: { endpoint: `https://${id}.example.invalid:6443` } } };
    await selector(path.join(installation, `clusters/${id}`), 'source_env ../../.envrc\nload_cluster "${PWD##*/}"\n');
    await selector(path.join(installation, `clusters/${id}/base`), 'source_env ../.envrc\nload_hetzner\n');
  }
  const application = path.join(installation, 'clusters/a/applications/restic');
  await selector(application, 'source_env ../../.envrc\nload_deployment restic\n');
  await writeRecord();
  assert.deepEqual(command('bash', ['-c', `export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"; exec direnv exec ${quote(installation)} kubectl config get-contexts -o name`])
    .trim().split(String.fromCharCode(10)).sort(), ['sample-production-a', 'sample-production-b']);
  const first = terminal(); const second = terminal();
  const [one, two] = await Promise.all([first.enter(installation), second.enter(installation)]);
  assert.notEqual(one.KUBECONFIG, two.KUBECONFIG, `parallel terminal shells own different files\n${first.diagnostics()}\n${second.diagnostics()}`);
  assert.notEqual(one.BARTL_SHELL_SESSION, two.BARTL_SHELL_SESSION);
  assert.match(one.BARTL_SHELL_SESSION, /^[1-9][0-9]*-[0-9a-f]{32}$/);
  assert.equal(one.GNUPGHOME, environment.GNUPGHOME);
  assert.equal(one.SSH_AUTH_SOCK, environment.SSH_AUTH_SOCK);
  for (const [key, value] of Object.entries(targetInputs)) {
    assert.equal(one[key], undefined, `${key}: inherited target/authentication must not survive installation activation`);
  }
  assert.equal(one.HCLOUD_CONFIG, '/dev/null');
  assert.equal(one.KUBECTL_KUBERC, 'false');
  for (const [key, value] of Object.entries(operationInputs)) assert.equal(one[key], value, `${key}: operation preference preserved`);
  assert.equal(one.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'));
  let active = await config(one.KUBECONFIG);
  assert.equal(active['current-context'], '__base_access_disabled__', 'never guess a cluster');
  assert.equal(active.contexts.length, 2, `interactive profile activation; PATH=${one.PATH}\n${first.diagnostics()}\n${second.diagnostics()}`);
  assert.equal(active.users[0].user.exec.command, 'pass');
  assert.equal(active.users[0].user.exec.interactiveMode, 'Never');
  assert.equal(active.users[1].user.exec.interactiveMode, 'IfAvailable');
  assert.deepEqual(active.users[0].user.exec.env, [{ name: 'PASSWORD_STORE_DIR', value: path.join(temporary, 'protected-store') }]);
  const requests = [];
  api = https.createServer({ key: await fs.readFile(path.join(temporary, 'api.key')),
    cert: Buffer.from(publicCA, 'base64') }, (request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization,
      impersonateUser: request.headers['impersonate-user'], impersonateGroup: request.headers['impersonate-group'] });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/version'
      ? { major: '1', minor: '34', gitVersion: 'v1.34.0' }
      : { apiVersion: 'v1', kind: 'SecretList', metadata: { resourceVersion: '1' }, items: [] }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const resourceManagedA = structuredClone(record.clusters.a);
  record.clusters.a = { management: 'external', ownership: 'external',
    kubeconfig: record.clusters.a.kubeconfig, observed: record.clusters.a.observed };
  record.clusters.a.observed.api.endpoint = `https://127.0.0.1:${api.address().port}`;
  await writeRecord();
  await first.run('direnv reload');
  const authenticated = await first.run('kubectx sample-production-a >/dev/null; kubens -f selected >/dev/null; kubectl get --raw=/version >/dev/null && helm list -o json >/dev/null; export AUTH_RESULT=$?');
  assert.equal(authenticated.AUTH_RESULT, '0', first.diagnostics());
  assert.equal(record.clusters.a.nodes, undefined, 'access-only day-2 authentication has no VM topology');
  assert.equal(authenticated.HCLOUD_TOKEN, undefined, 'externally administered access needs no provider credential');
  assert.ok(requests.some(request => request.url === '/version'), 'real kubectl reaches only the synthetic selected API');
  assert.ok(requests.some(request => request.url.startsWith('/api/v1/namespaces/selected/secrets')), 'Helm follows selected context and namespace, not inherited targets/SQL driver');
  for (const request of requests) {
    assert.equal(request.authorization, 'Bearer SYNTHETIC-NEVER-WRITE-THIS-TOKEN', 'real client executes selected pass credential');
    assert.equal(request.impersonateUser, undefined);
    assert.equal(request.impersonateGroup, undefined);
  }
  const providerState = await first.run('export PROVIDER_CONFIG_RESULT="$(hcloud --quiet=false config get config)"; export PROVIDER_TOKEN_RESULT="$(hcloud --quiet=false config get token --allow-sensitive)"');
  assert.equal(providerState.PROVIDER_CONFIG_RESULT, '/dev/null');
  assert.equal(providerState.PROVIDER_TOKEN_RESULT, '', 'no personal provider token/config fallback');
  record.clusters.a = resourceManagedA;
  await resetAccess();
  await first.run('direnv reload');
  requests.length = 0;
  assert.doesNotMatch(await fs.readFile(path.join(temporary, 'pass-entries'), 'utf8'), /providers\//,
    'root scopes never decrypt provider credentials');
  const machineA = path.join(installation, 'clusters/a/base');
  const machineB = path.join(installation, 'clusters/b/base');
  let machine = await first.enter(machineA);
  assert.equal(machine.HCLOUD_TOKEN, 'SYNTHETIC-providers/a/token');
  assert.equal(machine.HCLOUD_CONFIG, '/dev/null');
  assert.equal(machine.GNUPGHOME, environment.GNUPGHOME);
  assert.equal(machine.SSH_AUTH_SOCK, environment.SSH_AUTH_SOCK);
  assert.equal((await second.enter(machineB)).HCLOUD_TOKEN, 'SYNTHETIC-providers/b/token', 'second terminal selects its own provider');
  machine = await first.run('export NATIVE_PROVIDER_TOKEN="$(hcloud --quiet=false config get token --allow-sensitive)"');
  assert.equal(machine.NATIVE_PROVIDER_TOKEN, 'SYNTHETIC-providers/a/token', 'native hcloud consumes selected provider authentication');
  record.providers.a.credentials = { passEntry: 'providers/b/token' };
  await writeRecord();
  machine = await first.run('direnv reload');
  assert.equal(machine.HCLOUD_TOKEN, 'SYNTHETIC-providers/b/token', 'inventory reload rebinds selected provider');
  record.providers.a.credentials = { passEntry: 'providers/a/token' };
  await writeRecord();
  assert.equal((await first.run('direnv reload')).HCLOUD_TOKEN, 'SYNTHETIC-providers/a/token');
  const providerInstallation = path.join(temporary, 'another provider installation');
  await selector(providerInstallation, loader);
  const providerRecord = structuredClone(record);
  providerRecord.customer = 'another';
  providerRecord.providers.a.credentials = { passEntry: 'providers/b/token' };
  await fs.writeFile(path.join(providerInstallation, 'installation.yaml'), JSON.stringify(providerRecord));
  await selector(path.join(providerInstallation, 'clusters/a'), 'source_env ../../.envrc\nload_cluster "${PWD##*/}"\n');
  await selector(path.join(providerInstallation, 'clusters/a/base'), 'source_env ../.envrc\nload_hetzner\n');
  assert.equal((await first.enter(path.join(providerInstallation, 'clusters/a/base'))).HCLOUD_TOKEN,
    'SYNTHETIC-providers/b/token', 'installation switching selects its retained provider, not previous access');
  assert.equal((await first.enter(machineA)).HCLOUD_TOKEN, 'SYNTHETIC-providers/a/token');
  assert.equal((await first.enter(machineB)).HCLOUD_TOKEN, 'SYNTHETIC-providers/b/token');
  assert.equal((await first.enter(application)).HCLOUD_TOKEN, undefined, 'application scope has no provider token');
  assert.equal((await first.enter(installation)).HCLOUD_TOKEN, undefined, 'root scope has no provider token');
  await second.enter(installation);
  await first.enter(machineA);
  const sourceToken = path.join(installation, 'provider-token');
  await fs.writeFile(sourceToken, 'SYNTHETIC-FILE-PROVIDER-TOKEN\n', { mode: 0o600 });
  for (const [credential, expected] of [
    [{ file: 'provider-token' }, 'SYNTHETIC-FILE-PROVIDER-TOKEN'],
    [{ environment: 'ACME_PROVIDER_TOKEN' }, environment.ACME_PROVIDER_TOKEN],
    [{ environment: 'token' }, environment.token],
  ]) {
    record.providers.a.credentials = credential;
    await writeRecord();
    assert.equal((await first.run('direnv reload')).HCLOUD_TOKEN, expected, 'explicit native credential source');
  }
  for (const [label, credential] of [
    ['missing pass entry', { passEntry: 'missing' }],
    ['invalid pass path', { passEntry: '../providers/a/token' }],
    ['missing file', { file: 'missing-provider-token' }],
    ['missing environment source', { environment: 'UNSET_PROVIDER_TOKEN' }],
    ['absent source must not read local kind', { environment: 'kind' }],
    ['absent source must not read local reference', { environment: 'reference' }],
    ['absent source must not read local credential', { environment: 'credential' }],
    ['loader-owned output is not an input', { environment: 'HCLOUD_TOKEN' }],
    ['malformed reference', { passEntry: 'providers/a/token', environment: 'ACME_PROVIDER_TOKEN' }],
  ]) {
    record.providers.a.credentials = credential;
    await writeRecord();
    machine = await first.run('direnv reload');
    assert.equal(machine.HCLOUD_TOKEN, undefined, label);
    assert.equal(machine.HCLOUD_CONFIG, '/dev/null', label);
    assert.equal(machine.CLUSTER_ID, 'a', `${label}: failed provider binding publishes current scope`);
    assert.equal(machine.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'), `${label}: SSH stays independent`);
    assert.equal((await config(machine.KUBECONFIG)).contexts.length, 2, `${label}: Kubernetes stays independent`);
  }
  record.providers.a.credentials = { passEntry: 'providers/a/token' };
  await writeRecord();
  await fs.writeFile(path.join(temporary, 'deny-provider'), '');
  machine = await first.run('direnv reload');
  assert.equal(machine.HCLOUD_TOKEN, undefined, 'denied provider decryption does not revive prior/personal token');
  assert.equal((await config(machine.KUBECONFIG)).contexts.length, 2);
  await fs.rm(path.join(temporary, 'deny-provider'));
  assert.equal((await first.run('direnv reload')).HCLOUD_TOKEN, 'SYNTHETIC-providers/a/token');
  await first.enter(installation);
  const cacheRoot = path.dirname(path.dirname(one.KUBECONFIG));
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)'], { stdio: 'ignore' });
  gcChildren.push(live);
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const absentPID = exited.pid;
  await once(exited, 'exit');
  async function slot(pid) {
    const token = `${pid}-${randomBytes(16).toString('hex')}`;
    const directory = path.join(cacheRoot, `session-${token}`);
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(path.join(directory, 'owner'), `${token}\n`);
    await fs.writeFile(path.join(directory, 'kubeconfig'), JSON.stringify(active));
    await fs.writeFile(path.join(directory, 'source'), 'fixture');
    return directory;
  }
  const livingSlot = await slot(live.pid);
  await fs.utimes(livingSlot, new Date(0), new Date(0));
  const deniedSlot = await slot(1);
  const uncertainSlot = await slot(absentPID);
  const gcHelpers = loader.slice(loader.indexOf('base_valid_session()'), loader.indexOf('base_public_access()'));
  for (const diagnostic of ['Operation not permitted', 'Unrecognized process observation']) {
    // Controlled failure fixtures exercise conservative error handling, not identity discovery.
    command('bash', ['-c', `${gcHelpers}\ncache_root=${quote(cacheRoot)}\nbuiltin() { printf '%s\\n' ${quote(diagnostic)} >&2; return 1; }\nbase_gc_slots`]);
    assert.ok((await fs.stat(uncertainSlot)).isDirectory(), `${diagnostic}: no deletion`);
  }
  command('bash', ['-c', `shopt -u nullglob\n${gcHelpers}\ncache_root=${quote(cacheRoot)}\nbase_gc_slots`]);
  await assert.rejects(fs.stat(uncertainSlot), { code: 'ENOENT' }, 'positive GC also works with unmatched glob literals');
  const orphanSlot = await slot(absentPID); // Collected by the subsequent normal direnv activation.
  const unrelatedSlot = await slot(absentPID);
  await fs.writeFile(path.join(unrelatedSlot, 'unrelated-work'), 'preserve');
  const invalidOwnerSlot = await slot(absentPID);
  await fs.writeFile(path.join(invalidOwnerSlot, 'owner'), 'wrong-token');
  const symlinkSlot = await slot(absentPID);
  const untouched = path.join(temporary, 'untouched');
  await fs.writeFile(untouched, 'preserve');
  await fs.rm(path.join(symlinkSlot, 'kubeconfig'));
  await fs.symlink(untouched, path.join(symlinkSlot, 'kubeconfig'));
  const directoryLink = path.join(cacheRoot, `session-${absentPID}-${randomBytes(16).toString('hex')}`);
  await fs.symlink(unrelatedSlot, directoryLink);
  await first.run('direnv reload');
  await assert.rejects(fs.stat(orphanSlot), { code: 'ENOENT' }, 'confirmed absent owner is collected');
  assert.ok((await fs.stat(livingSlot)).isDirectory(), 'old live slot is not age-collected');
  assert.ok((await fs.stat(deniedSlot)).isDirectory(), 'live or permission-denied PID is not collected');
  assert.equal(await fs.readFile(path.join(unrelatedSlot, 'unrelated-work'), 'utf8'), 'preserve');
  assert.equal(await fs.readFile(path.join(invalidOwnerSlot, 'owner'), 'utf8'), 'wrong-token');
  assert.ok((await fs.lstat(directoryLink)).isSymbolicLink());
  assert.ok((await fs.lstat(path.join(symlinkSlot, 'kubeconfig'))).isSymbolicLink());
  assert.equal(await fs.readFile(untouched, 'utf8'), 'preserve');
  const missing = terminal(false);
  const missingState = await missing.enter(installation);
  assert.equal(missingState.BARTL_SHELL_SESSION, undefined, 'loader never creates a caller token');
  assert.equal(path.basename(missingState.KUBECONFIG), 'disabled');
  assert.equal(missingState.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'), 'SSH does not require a Kubernetes session token');
  const missingRefusal = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
    env: missingState, encoding: 'utf8' });
  assert.match(missingRefusal.stderr, /context.*not found.*__base_access_disabled__/);
  const missingHelm = spawnSync('helm', ['list'], { env: missingState, encoding: 'utf8' });
  assert.notEqual(missingHelm.status, 0);
  assert.match(missingHelm.stderr, /context.*__base_access_disabled__/);
  assert.doesNotMatch(missingHelm.stderr, /localhost:8080|connect:|dial tcp/);
  const invalidState = await missing.run('export BARTL_SHELL_SESSION="../escape"; direnv reload');
  assert.equal(path.basename(invalidState.KUBECONFIG), 'disabled');
  assert.equal(invalidState.BARTL_SHELL_SESSION, '../escape', 'invalid caller input is not overwritten');
  const deadState = await missing.run(`export BARTL_SHELL_SESSION=${quote(`${absentPID}-${randomBytes(16).toString('hex')}`)}; direnv reload`);
  assert.equal(path.basename(deadState.KUBECONFIG), 'disabled', 'an absent owner PID cannot activate a slot');
  assert.deepEqual((await config(two.KUBECONFIG)).contexts.length, 2);
  const readOnlyTemp = path.join(temporary, 'read-only-temp');
  await fs.mkdir(readOnlyTemp, { mode: 0o500 });
  for (const [label, unusableTemp] of [['missing', path.join(temporary, 'missing-temp', 'nested')],
    ['unwritable', readOnlyTemp]]) {
    const shell = terminal();
    const before = await shell.run(`export TMPDIR=${quote(unusableTemp)}`);
    assert.equal(before.KUBECONFIG, personal, `${label}: prior personal config exists`);
    const failed = await shell.enter(installation);
    assert.equal(failed.KUBECONFIG, installation, `${label}: directory-valued fail-closed target`);
    assert.equal(failed.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'));
    const refused = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
      env: failed, encoding: 'utf8' });
    assert.notEqual(refused.status, 0, label);
    assert.match(refused.stderr, /is a directory/, `${label}: native local refusal`);
    assert.doesNotMatch(refused.stderr, /localhost:8080|connect:|dial tcp/, label);
  }
  await fs.chmod(readOnlyTemp, 0o700);
  // Exercise native kubectx/kubens without querying the synthetic API.
  await first.run('kubectx sample-production-b >/dev/null; kubens -f chosen >/dev/null');
  assert.equal((await config(two.KUBECONFIG))['current-context'], '__base_access_disabled__');
  const sub = await first.enter(application);
  assert.equal(sub.KUBECONFIG, one.KUBECONFIG);
  assert.equal(sub.BARTL_SHELL_SESSION, one.BARTL_SHELL_SESSION, 'caller token survives direnv reversal');
  assert.equal(sub.KUBE_CONTEXT, 'sample-production-a', `explicit package metadata does not change interactive selection\n${first.diagnostics()}`);
  assert.equal(sub.NS, 'backup');
  assert.match(first.diagnostics(), /Package instructions: use the owning artifact documentation for oci:\/\/example\.invalid\/restic version 0\.3\.0/);
  assert.doesNotMatch(first.diagnostics(), /https:\/\/github\.com\//);
  active = await config(one.KUBECONFIG);
  assert.equal(active['current-context'], 'sample-production-b');
  assert.equal(active.contexts.find(item => item.name.endsWith('-b')).context.namespace, 'chosen');
  record.packages.restic.chart = 'oci://ghcr.io/bartlapp/bartl-restic';
  record.packages.restic.version = '0.4.0';
  await writeRecord();
  const beforeReload = first.diagnostics().length;
  const reloaded = await first.run('direnv reload');
  assert.equal(reloaded.PACKAGE_VERSION, '0.4.0');
  assert.equal(reloaded.CHART_REF, record.packages.restic.chart);
  assert.equal(reloaded.KUBE_CONTEXT, 'sample-production-a');
  assert.equal(reloaded.NS, 'backup');
  assert.equal(reloaded.RELEASE, 'backup');
  assert.match(first.diagnostics().slice(beforeReload), /Package instructions: https:\/\/github\.com\/bartlapp\/bartl-restic\/blob\/v0\.4\.0\/README\.md/);
  assert.doesNotMatch(first.diagnostics().slice(beforeReload), /blob\/v0\.3\.0/);
  assert.equal((await config(two.KUBECONFIG))['current-context'], '__base_access_disabled__',
    'package instruction reload leaves the other terminal independent');
  await first.enter(installation);
  assert.equal((await config(one.KUBECONFIG))['current-context'], 'sample-production-b');
  // Editing only a public input resets selection, not to the first cluster.
  record.clusters.a.kubeconfig.access.namespace = 'retained-default';
  await writeRecord();
  await first.run('direnv reload');
  assert.equal((await config(one.KUBECONFIG))['current-context'], '__base_access_disabled__');
  const failureCases = [
    ['malformed inventory', async () => fs.writeFile(path.join(installation, 'installation.yaml'), '[broken')],
    ['unknown kubeconfig field', async () => {
      record.clusters.a.kubeconfig.unexpected = true; await writeRecord(); }],
    ['missing inline access', async () => { delete record.clusters.a.kubeconfig.access; await writeRecord(); }],
    ['unexpected credential file', async () => {
      record.clusters.a.kubeconfig.credential.file = '/protected/credential'; await writeRecord(); }],
    ['missing ExecCredential reference', async () => { delete record.clusters.a.kubeconfig.credential; await writeRecord(); }],
    ['embedded token', async () => { record.clusters.a.kubeconfig.access.token = 'FORBIDDEN-EMBEDDED-TOKEN'; await writeRecord(); }],
    ['embedded key', async () => { record.clusters.a.kubeconfig.access['client-key-data'] = 'FORBIDDEN-EMBEDDED-KEY'; await writeRecord(); }],
    ['unexpected exec', async () => { record.clusters.a.kubeconfig.access.exec = { command: 'sh' }; await writeRecord(); }],
    ['exec requires interactive stdin', async () => { record.clusters.a.kubeconfig.access.interactiveMode = 'Always'; await writeRecord(); }],
    ['unexpected exec environment', async () => { record.clusters.a.kubeconfig.access.env = [{ name: 'GNUPGHOME', value: '/other/keyring' }]; await writeRecord(); }],
    ['insecure endpoint', async () => { record.clusters.a.observed.api.endpoint = 'http://a.example.invalid'; await writeRecord(); }],
    ['reserved disabled context', async () => { record.clusters.a.kubeconfig.context = '__base_access_disabled__'; await writeRecord(); }],
    ['external CA file', async () => { record.clusters.a.kubeconfig.access['certificate-authority'] = '/private/ca'; await writeRecord(); }],
    ['malformed CA', async () => { record.clusters.a.kubeconfig.access.certificateAuthorityData = 'bm90LWEtY2VydGlmaWNhdGU='; await writeRecord(); }],
    ['private material hidden after CA', async () => { record.clusters.a.kubeconfig.access.certificateAuthorityData =
      Buffer.from(`${Buffer.from(publicCA, 'base64')}\n-----BEGIN PRIVATE KEY-----\nU0VDUkVU\n-----END PRIVATE KEY-----\n`).toString('base64'); await writeRecord(); }],
    ['denied decryption', async () => fs.writeFile(path.join(temporary, 'deny'), '')],
    ['missing pass', async () => first.run(`export PATH=${quote(withoutPass)}`)],
    ['missing entry', async () => { record.clusters.a.kubeconfig.credential.passEntry = 'missing'; await writeRecord(); }],
  ];
  for (const [label, change] of failureCases) {
    await resetAccess();
    await change();
    const failed = await first.run('direnv reload');
    assert.equal(failed.KUBECONFIG, one.KUBECONFIG, label);
    assert.equal(failed.PASSWORD_STORE_DIR, '/dev/null', `${label}\n${first.diagnostics()}`);
    assert.equal(failed.KUBE_CONTEXT, undefined, label);
    assert.equal(failed.BARTL_SSH_CONFIG, label === 'malformed inventory' ? undefined : path.join(installation, 'ssh.config'),
      `${label}: SSH remains independent of Kubernetes credentials, but inventory must parse`);
    if (label === 'denied decryption') {
      const ssh = spawnSync('ssh', ['-F', failed.BARTL_SSH_CONFIG, '-G', 'c1n1'], {
        env: failed, encoding: 'utf8' });
      assert.equal(ssh.status, 0, ssh.stderr);
      assert.match(ssh.stdout, /^hostname 192\.0\.2\.10$/m, 'agent-based SSH alias remains usable without pass');
    }
    assert.deepEqual((await config(one.KUBECONFIG)).contexts, [], `${label}: previous access file invalidated`);
    const refused = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
      env: failed, encoding: 'utf8' });
    assert.notEqual(refused.status, 0, label);
    assert.match(refused.stderr, /context.*(not found|does not exist).*__base_access_disabled__/, label);
    assert.doesNotMatch(refused.stderr, /localhost:8080|connect:|dial tcp/, label);
    await fs.rm(path.join(temporary, 'deny'), { force: true });
    if (label === 'missing pass') await first.run(`export PATH=${quote(environment.PATH)}`);
    await resetAccess();
    const recovered = await first.run('direnv reload');
    assert.equal(recovered.KUBECONFIG, one.KUBECONFIG, `${label}: retry`);
    assert.equal((await config(one.KUBECONFIG)).contexts.length, 2, `${label}: profiles restored`);
  }
  await first.run('kubectl config use-context sample-production-b >/dev/null');
  const other = path.join(temporary, 'other customer');
  await selector(other, loader);
  await fs.writeFile(path.join(other, 'installation.yaml'), JSON.stringify({ ...record, customer: 'other',
    credentials: { passStore: 'unavailable-store' } }));
  const failedSwitch = await first.enter(other);
  assert.equal(failedSwitch.KUBECONFIG, one.KUBECONFIG);
  assert.equal(failedSwitch.BARTL_SSH_CONFIG, path.join(other, 'ssh.config'),
    'SSH selects the new installation independently of denied Kubernetes credentials');
  assert.notEqual(failedSwitch.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'), 'no previous-customer SSH fallback');
  assert.deepEqual((await config(one.KUBECONFIG)).contexts, []);
  assert.equal((await config(two.KUBECONFIG)).contexts.length, 2, 'failure does not invalidate another terminal');
  await first.enter(installation);
  assert.equal((await config(one.KUBECONFIG))['current-context'], '__base_access_disabled__',
    'failed customer switch cannot revive the previous customer selection');
  await fs.writeFile(path.join(other, 'installation.yaml'), JSON.stringify({ ...record, customer: 'other' }));
  const otherState = await first.enter(other);
  assert.equal(otherState.KUBECONFIG, one.KUBECONFIG, 'one writable slot across customers');
  assert.equal((await config(otherState.KUBECONFIG))['current-context'], '__base_access_disabled__');
  await first.run('kubectx sample-production-b >/dev/null');
  await first.enter(installation);
  assert.equal((await config(one.KUBECONFIG))['current-context'], '__base_access_disabled__',
    'successful customer switches reset selection too');
  const personalBeforeTamper = await fs.readFile(personal, 'utf8');
  const disabledPath = path.join(cacheRoot, 'disabled');
  await fs.rm(disabledPath);
  await fs.symlink(personal, disabledPath);
  const tampered = await missing.run('direnv reload');
  assert.notEqual(tampered.KUBECONFIG, disabledPath, 'an unsafe disabled-cache path is never exported');
  assert.deepEqual((await config(tampered.KUBECONFIG)).contexts, []);
  const tamperedRefusal = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
    env: tampered, encoding: 'utf8' });
  assert.match(tamperedRefusal.stderr, /context.*not found.*__base_access_disabled__/);
  assert.equal(await fs.readFile(personal, 'utf8'), personalBeforeTamper, 'cache symlink target is not changed');
  assert.ok((await fs.lstat(disabledPath)).isSymbolicLink());
  await fs.rm(disabledPath);
  // Fresh-checkout inventory inputs: no retained access.yaml or SSH trust files.
  for (const id of ['a', 'b']) {
    record.clusters[id].kubeconfig.access = { ...access(id),
      namespace: id === 'a' ? 'application' : 'backup' };
  }
  record.sshAccess = { endpoints: { guest: { owner: { kind: 'vm', id: 'guest' }, aliases: ['c1n1', 'a-node1'],
      host: '192.0.2.10', user: 'debian' } } };
  record.certificateAuthorities = { repository: { certificates: Buffer.from(publicCA, 'base64').toString().repeat(400),
    files: ['applications/app/repository/ca.crt', 'applications/other/repository/ca.crt'] } };
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > 200000, 'realistic CA bundle exceeds a single native argument limit');
  await writeRecord();
  await first.enter(installation);
  await second.run('direnv reload');
  await first.run('kubectx sample-production-a >/dev/null; kubens -f first-inline >/dev/null');
  await second.run('kubectx sample-production-b >/dev/null; kubens -f second-inline >/dev/null');
  await first.run('direnv reload');
  assert.equal((await config(one.KUBECONFIG))['current-context'], 'sample-production-a');
  assert.equal((await config(two.KUBECONFIG))['current-context'], 'sample-production-b');
  assert.equal((await config(one.KUBECONFIG)).contexts.find(c => c.name.endsWith('-a')).context.namespace, 'first-inline');
  const nativeSSH = command('env', [`BARTL_SSH_CONFIG=${path.join(installation, 'ssh.config')}`, 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']);
  assert.match(nativeSSH, /hostname 192.0.2.10/);
  assert.match(nativeSSH, /stricthostkeychecking accept-new/);
  assert.ok(nativeSSH.includes(`userknownhostsfile ${path.join(installation, 'known_hosts')}`));
  assert.doesNotMatch(nativeSSH, /identityfile .*administrator.pub/);
  assert.match(nativeSSH, /^identitiesonly no$/m);
  assert.match(command('env', ['-u', 'BARTL_SSH_CONFIG', 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']), /hostname 192.0.2.10/,
    'explicit native -F needs no environment selection or adapter');
  assert.equal(await fs.readFile(path.join(installation, 'applications/app/repository/ca.crt'), 'utf8'),
    await fs.readFile(path.join(installation, 'applications/other/repository/ca.crt'), 'utf8'));
  await assert.rejects(fs.access(path.join(installation, 'applications/app/protected/ssh_known_hosts')));
  await assert.rejects(fs.access(path.join(installation, 'clusters/a/base/known_hosts')));
  await fs.writeFile(path.join(temporary, 'deny'), '');
  const deniedInline = await first.run('direnv reload');
  assert.deepEqual((await config(deniedInline.KUBECONFIG)).contexts, []);
  assert.equal(deniedInline.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'));
  assert.match(command('env', [`BARTL_SSH_CONFIG=${deniedInline.BARTL_SSH_CONFIG}`, 'ssh', '-G', '-F', deniedInline.BARTL_SSH_CONFIG, 'c1n1']), /hostname 192.0.2.10/);
  await fs.rm(path.join(temporary, 'deny'));
  const trustPath = path.join(installation, 'known_hosts');
  const trustBytes = 'retained.example ssh-ed25519 AAAA retained trust\n';
  await fs.writeFile(trustPath, trustBytes);
  await fs.rm(path.join(installation, 'ssh.config'));
  await first.run('direnv reload');
  assert.equal(await fs.readFile(trustPath, 'utf8'), trustBytes, 'reload never overwrites native trust');
  assert.match(command('env', [`BARTL_SSH_CONFIG=${path.join(installation, 'ssh.config')}`, 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'a-node1']), /hostname 192.0.2.10/);
  for (const invalidAccess of [
    { ...record.clusters.a.kubeconfig.access, namespace: false },
    { ...record.clusters.a.kubeconfig.access, interactiveMode: null },
    { ...record.clusters.a.kubeconfig.access, token: 'FORBIDDEN-EMBEDDED' },
  ]) {
    const saved = record.clusters.a.kubeconfig.access;
    record.clusters.a.kubeconfig.access = invalidAccess;
    await writeRecord();
    const refused = await first.run('direnv reload');
    assert.deepEqual((await config(refused.KUBECONFIG)).contexts, [], 'invalid inline access fails closed');
    assert.equal(refused.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'), 'SSH survives invalid Kubernetes inputs');
    record.clusters.a.kubeconfig.access = saved;
  }
  const savedSSH = record.sshAccess;
  delete record.sshAccess;
  await writeRecord();
  await first.run('direnv reload');
  assert.doesNotMatch(command('env', [`BARTL_SSH_CONFIG=${path.join(installation, 'ssh.config')}`, 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']),
    /hostname 192.0.2.10/, 'removing inventory bindings clears generated SSH aliases');
  record.sshAccess = savedSSH;
  record.sshAccess.endpoints.guest.aliases = 'c1n1';
  await writeRecord();
  const invalidSSH = await first.run('direnv reload');
  assert.equal(invalidSSH.BARTL_SSH_CONFIG, undefined, 'malformed alias collection cannot expose SSH bindings');
  record.sshAccess.endpoints.guest.aliases = ['c1n1', 'a-node1'];
  await writeRecord();
  await first.run('direnv reload');
  const protectedBefore = await fs.readFile(personal, 'utf8');
  await fs.rm(trustPath);
  await fs.symlink(personal, trustPath);
  const refusedSSH = await first.run('direnv reload');
  assert.equal(refusedSSH.BARTL_SSH_CONFIG, undefined, 'unsafe output cannot expose stale root SSH');
  assert.equal(await fs.readFile(personal, 'utf8'), protectedBefore, 'public projection must not follow symlink output');
  await fs.rm(trustPath);
  await fs.writeFile(trustPath, trustBytes);
  const outside = await first.enter(temporary);
  assert.equal(outside.KUBECONFIG, personal);
  assert.equal(outside.PASSWORD_STORE_DIR, '/personal/store');
  assert.equal(outside.BARTL_SSH_CONFIG, undefined);
  for (const [key, value] of Object.entries({ ...targetInputs, ...operationInputs,
    HCLOUD_CONFIG: environment.HCLOUD_CONFIG, KUBECTL_KUBERC: 'true',
    GNUPGHOME: environment.GNUPGHOME, SSH_AUTH_SOCK: environment.SSH_AUTH_SOCK })) {
    assert.equal(outside[key], value, `${key}: leaving restores caller environment`);
  }
  for await (const entry of await fs.readdir(temporary, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.parentPath.includes('base-k3s-')) continue;
    const bytes = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8');
    assert.ok(!bytes.includes('SYNTHETIC-NEVER-WRITE-THIS-TOKEN'));
    assert.ok(!bytes.includes('FORBIDDEN-EMBEDDED'));
    assert.ok(!bytes.includes('SYNTHETIC-providers/'), 'provider tokens are not cached as public configuration');
  }
  assert.ok(!terminals.some(item => item.diagnostics().includes('SYNTHETIC-NEVER-WRITE-THIS-TOKEN')));
  console.log('PASS: prepared interactive Bash/direnv, inherited target isolation, native TLS kubectl/Helm exec authentication, selected-provider scope/reload/switch/failure, two-shell and subdirectory selection, supplied SSH effective configuration, fail-closed access, conservative orphan GC and secret-free public output.');
} finally {
  for (const item of terminals) item.close();
  for (const child of gcChildren) child.kill();
  if (api) await new Promise(resolve => api.close(resolve));
  await fs.rm(temporary, { recursive: true, force: true });
}
