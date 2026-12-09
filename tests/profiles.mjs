import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';

// Synthetic pass output only; no provider, Kubernetes API or real keyring access.
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'base-profiles-')));
const installation = path.join(temporary, 'customer installation');
const bin = path.join(temporary, 'bin');
const personal = path.join(temporary, 'personal.json');
const environment = { ...process.env, DIRENV_CONFIG: path.join(temporary, 'config'),
  XDG_DATA_HOME: path.join(temporary, 'data'), TMPDIR: `${temporary}/`,
  KUBECONFIG: personal, PASSWORD_STORE_DIR: '/personal/store',
  GNUPGHOME: '/synthetic/inherited/keyring', PATH: `${bin}:${process.env.PATH}` };
for (const key of Object.keys(environment)) if (key.startsWith('DIRENV_') && key !== 'DIRENV_CONFIG') delete environment[key];
delete environment.BARTL_SHELL_SESSION;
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
function terminal(withSession = true) {
  const child = spawn('bash', ['--noprofile', '--norc', '-i'], { cwd: temporary,
    env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  if (withSession) child.stdin.write('export BARTL_SHELL_SESSION="$$-$(openssl rand -hex 16)"\n');
  child.stdin.write('eval "$(direnv hook bash)"\n');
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
    async enter(directory) { return this.run(`cd ${quote(directory)}; eval "$(direnv export bash)"`); },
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
function profile(id) {
  const context = `sample-production-${id}`;
  return { apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: id, cluster: { server: `https://${id}.example.invalid:6443`, 'certificate-authority-data': publicCA } }],
    contexts: [{ name: context, context: { cluster: id, user: id } }],
    users: [{ name: id, user: { exec: { apiVersion: 'client.authentication.k8s.io/v1',
      command: 'pass', args: ['show', `clusters/${id}/exec`], interactiveMode: id === 'a' ? 'Never' : 'IfAvailable' } } }],
    'current-context': context };
}
async function writeRecord() { await fs.writeFile(path.join(installation, 'installation.yaml'), JSON.stringify(record)); }
async function writeProfile(id, value = profile(id)) { await fs.writeFile(path.join(installation, `${id}.json`), typeof value === 'string' ? value : JSON.stringify(value)); }
async function config(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
try {
  await fs.mkdir(bin, { recursive: true });
  // Generate only a synthetic public certificate; discard its private key.
  publicCA = Buffer.from(command('openssl', ['req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=synthetic.invalid',
    '-days', '1', '-keyout', '/dev/null'])).toString('base64');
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
[ ! -e ${quote(path.join(temporary, 'deny'))} ] || exit 94
case "$2" in clusters/a/exec|clusters/b/exec) ;; *) exit 95 ;; esac
printf '%s\\n' '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"SYNTHETIC-NEVER-WRITE-THIS-TOKEN"}}'
`, { mode: 0o755 });
  const withoutPass = path.join(temporary, 'tools-without-pass');
  await fs.mkdir(withoutPass);
  for (const program of ['bash', 'direnv', 'yq', 'jq', 'openssl', 'shasum', 'id', 'mkdir',
    'chmod', 'dirname', 'cat', 'rm', 'rmdir', 'mktemp', 'grep', 'sed', 'tr', 'sort', 'date', 'kubectl']) {
    const executable = command('bash', ['-c', `command -v ${program}`]).trim();
    await fs.symlink(executable, path.join(withoutPass, program));
  }
  assert.notEqual(spawnSync(path.join(withoutPass, 'bash'), ['-c', 'command -v pass'], {
    env: { ...environment, PATH: withoutPass } }).status, 0, 'missing-pass fixture has no ambient pass fallback');
  const loader = await fs.readFile(new URL('../installation.envrc', import.meta.url), 'utf8');
  await selector(installation, loader);
  await fs.writeFile(path.join(installation, 'ssh.config'), 'Host c1n1\n  HostName 192.0.2.10\n  User operator\n');
  for (const id of ['a', 'b']) {
    record.clusters[id] = { kubeconfig: { profile: `${id}.json`, context: `sample-production-${id}`, credential: { passEntry: `clusters/${id}/exec` } },
      observed: { api: { endpoint: `https://${id}.example.invalid:6443` } } };
    await writeProfile(id);
    await selector(path.join(installation, `clusters/${id}`), 'source_env ../../.envrc\nload_cluster "${PWD##*/}"\n');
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
  assert.equal(one.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'));
  let active = await config(one.KUBECONFIG);
  assert.equal(active['current-context'], '__base_access_disabled__', 'never guess a cluster');
  assert.equal(active.contexts.length, 2);
  assert.equal(active.users[0].user.exec.command, 'pass');
  assert.equal(active.users[0].user.exec.interactiveMode, 'Never');
  assert.equal(active.users[1].user.exec.interactiveMode, 'IfAvailable');
  assert.deepEqual(active.users[0].user.exec.env, [{ name: 'PASSWORD_STORE_DIR', value: path.join(temporary, 'protected-store') }]);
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
  await first.run('direnv reload; eval "$(direnv export bash)"');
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
    env: { ...environment, ...missingState }, encoding: 'utf8' });
  assert.match(missingRefusal.stderr, /context.*not found.*__base_access_disabled__/);
  const invalidState = await missing.run('export BARTL_SHELL_SESSION="../escape"; direnv reload; eval "$(direnv export bash)"');
  assert.equal(path.basename(invalidState.KUBECONFIG), 'disabled');
  assert.equal(invalidState.BARTL_SHELL_SESSION, '../escape', 'invalid caller input is not overwritten');
  const deadState = await missing.run(`export BARTL_SHELL_SESSION=${quote(`${absentPID}-${randomBytes(16).toString('hex')}`)}; direnv reload; eval "$(direnv export bash)"`);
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
      env: { ...environment, ...failed }, encoding: 'utf8' });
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
  active = await config(one.KUBECONFIG);
  assert.equal(active['current-context'], 'sample-production-b');
  assert.equal(active.contexts.find(item => item.name.endsWith('-b')).context.namespace, 'chosen');
  await first.run('direnv reload; eval "$(direnv export bash)"');
  await first.enter(installation);
  assert.equal((await config(one.KUBECONFIG))['current-context'], 'sample-production-b');
  // Editing only a public input resets selection, not to the first cluster.
  const modified = profile('a'); modified.contexts[0].context.namespace = 'retained-default';
  await writeProfile('a', modified);
  await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.equal((await config(one.KUBECONFIG))['current-context'], '__base_access_disabled__');
  const failureCases = [
    ['malformed inventory', async () => fs.writeFile(path.join(installation, 'installation.yaml'), '[broken')],
    ['malformed YAML', async () => writeProfile('a', '[broken')],
    ['embedded token', async () => { const p = profile('a'); p.users[0].user.token = 'FORBIDDEN-EMBEDDED-TOKEN'; await writeProfile('a', p); }],
    ['embedded key', async () => { const p = profile('a'); p.users[0].user['client-key-data'] = 'FORBIDDEN-EMBEDDED-KEY'; await writeProfile('a', p); }],
    ['unexpected exec', async () => { const p = profile('a'); p.users[0].user.exec.command = 'sh'; await writeProfile('a', p); }],
    ['exec requires interactive stdin', async () => { const p = profile('a'); p.users[0].user.exec.interactiveMode = 'Always'; await writeProfile('a', p); }],
    ['unexpected exec environment', async () => { const p = profile('a'); p.users[0].user.exec.env = [{ name: 'GNUPGHOME', value: '/other/keyring' }]; await writeProfile('a', p); }],
    ['foreign endpoint', async () => { const p = profile('a'); p.clusters[0].cluster.server = 'https://foreign.invalid'; await writeProfile('a', p); }],
    ['foreign context', async () => { const p = profile('a'); p.contexts[0].name = 'foreign'; await writeProfile('a', p); }],
    ['reserved disabled context', async () => { const p = profile('a');
      record.clusters.a.kubeconfig.context = p.contexts[0].name = '__base_access_disabled__';
      p['current-context'] = '__base_access_disabled__'; await writeRecord(); await writeProfile('a', p); }],
    ['external CA file', async () => { const p = profile('a'); p.clusters[0].cluster['certificate-authority'] = '/private/ca'; await writeProfile('a', p); }],
    ['malformed CA', async () => { const p = profile('a'); p.clusters[0].cluster['certificate-authority-data'] = 'bm90LWEtY2VydGlmaWNhdGU='; await writeProfile('a', p); }],
    ['private material hidden after CA', async () => { const p = profile('a'); p.clusters[0].cluster['certificate-authority-data'] =
      Buffer.from(`${Buffer.from(publicCA, 'base64')}\\n-----BEGIN PRIVATE KEY-----\\nU0VDUkVU\\n-----END PRIVATE KEY-----\\n`).toString('base64'); await writeProfile('a', p); }],
    ['denied decryption', async () => fs.writeFile(path.join(temporary, 'deny'), '')],
    ['missing pass', async () => first.run(`export PATH=${quote(withoutPass)}`)],
    ['missing entry', async () => { record.clusters.a.kubeconfig.credential.passEntry = 'missing'; await writeRecord(); }],
  ];
  for (const [label, change] of failureCases) {
    await writeProfile('a');
    await change();
    const failed = await first.run('direnv reload; eval "$(direnv export bash)"');
    assert.equal(failed.KUBECONFIG, one.KUBECONFIG, label);
    assert.equal(failed.PASSWORD_STORE_DIR, '/dev/null', `${label}\n${first.diagnostics()}`);
    assert.equal(failed.KUBE_CONTEXT, undefined, label);
    assert.equal(failed.BARTL_SSH_CONFIG, label === 'malformed inventory' ? undefined : path.join(installation, 'ssh.config'),
      `${label}: SSH remains independent of Kubernetes credentials, but inventory must parse`);
    if (label === 'denied decryption') {
      const ssh = spawnSync('ssh', ['-F', failed.BARTL_SSH_CONFIG, '-G', 'c1n1'], {
        env: { ...environment, ...failed }, encoding: 'utf8' });
      assert.equal(ssh.status, 0, ssh.stderr);
      assert.match(ssh.stdout, /^hostname 192\.0\.2\.10$/m, 'agent-based SSH alias remains usable without pass');
    }
    assert.deepEqual((await config(one.KUBECONFIG)).contexts, [], `${label}: previous access file invalidated`);
    const refused = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
      env: { ...environment, ...failed }, encoding: 'utf8' });
    assert.notEqual(refused.status, 0, label);
    assert.match(refused.stderr, /context.*(not found|does not exist).*__base_access_disabled__/, label);
    assert.doesNotMatch(refused.stderr, /localhost:8080|connect:|dial tcp/, label);
    await fs.rm(path.join(temporary, 'deny'), { force: true });
    if (label === 'missing pass') await first.run(`export PATH=${quote(environment.PATH)}`);
    record.clusters.a.kubeconfig.credential.passEntry = 'clusters/a/exec';
    record.clusters.a.kubeconfig.context = 'sample-production-a';
    await writeRecord(); await writeProfile('a');
    const recovered = await first.run('direnv reload; eval "$(direnv export bash)"');
    assert.equal(recovered.KUBECONFIG, one.KUBECONFIG, `${label}: retry`);
    assert.equal((await config(one.KUBECONFIG)).contexts.length, 2, `${label}: profiles restored`);
  }
  await first.run('kubectl config use-context sample-production-b >/dev/null');
  const other = path.join(temporary, 'other customer');
  await selector(other, loader);
  await fs.writeFile(path.join(other, 'installation.yaml'), JSON.stringify({ ...record, customer: 'other' }));
  const failedSwitch = await first.enter(other); // Declared profiles do not exist here.
  assert.equal(failedSwitch.KUBECONFIG, one.KUBECONFIG);
  assert.equal(failedSwitch.BARTL_SSH_CONFIG, undefined, 'no previous-customer SSH fallback');
  assert.deepEqual((await config(one.KUBECONFIG)).contexts, []);
  assert.equal((await config(two.KUBECONFIG)).contexts.length, 2, 'failure does not invalidate another terminal');
  await first.enter(installation);
  assert.equal((await config(one.KUBECONFIG))['current-context'], '__base_access_disabled__',
    'failed customer switch cannot revive the previous customer selection');
  for (const id of ['a', 'b']) await fs.copyFile(path.join(installation, `${id}.json`), path.join(other, `${id}.json`));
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
  const tampered = await missing.run('direnv reload; eval "$(direnv export bash)"');
  assert.notEqual(tampered.KUBECONFIG, disabledPath, 'an unsafe disabled-cache path is never exported');
  assert.deepEqual((await config(tampered.KUBECONFIG)).contexts, []);
  const tamperedRefusal = spawnSync('kubectl', ['get', '--raw=/version', '--request-timeout=1s'], {
    env: { ...environment, ...tampered }, encoding: 'utf8' });
  assert.match(tamperedRefusal.stderr, /context.*not found.*__base_access_disabled__/);
  assert.equal(await fs.readFile(personal, 'utf8'), personalBeforeTamper, 'cache symlink target is not changed');
  assert.ok((await fs.lstat(disabledPath)).isSymbolicLink());
  await fs.rm(disabledPath);
  // Fresh-checkout inventory inputs: no retained access.yaml or SSH trust files.
  for (const id of ['a', 'b']) {
    delete record.clusters[id].kubeconfig.profile;
    record.clusters[id].kubeconfig.access = { certificateAuthorityData: publicCA,
      namespace: id === 'a' ? 'application' : 'backup', interactiveMode: id === 'a' ? 'Never' : 'IfAvailable' };
    await fs.rm(path.join(installation, `${id}.json`));
  }
  record.sshAccess = { identities: { admin: { publicKey: 'ssh-ed25519 AAAA fixture', publicKeyFile: 'administrator.pub' } },
    endpoints: { guest: { owner: { kind: 'vm', id: 'guest' }, aliases: ['c1n1', 'a-node1'],
      host: '192.0.2.10', user: 'debian', identity: 'admin', hostKeys: ['ssh-ed25519 AAAA fixture'],
      configFile: 'clusters/a/base/ssh.config', knownHostsFile: 'clusters/a/base/known_hosts' } } };
  record.certificateAuthorities = { repository: { certificates: Buffer.from(publicCA, 'base64').toString().repeat(400),
    files: ['applications/app/repository/ca.crt', 'applications/other/repository/ca.crt'] } };
  record.serviceAccess = { app: { ssh: { host: 'git.example.invalid', port: 2222,
    hostKeys: ['ssh-ed25519 AAAA fixture'], knownHostsFile: 'applications/app/protected/ssh_known_hosts',
    publicKeyFile: 'applications/app/protected/ssh_host.pub' } } };
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > 200000, 'realistic CA bundle exceeds a single native argument limit');
  await writeRecord();
  await first.enter(installation);
  await second.run('direnv reload; eval "$(direnv export bash)"');
  await first.run('kubectx sample-production-a >/dev/null; kubens -f first-inline >/dev/null');
  await second.run('kubectx sample-production-b >/dev/null; kubens -f second-inline >/dev/null');
  await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.equal((await config(one.KUBECONFIG))['current-context'], 'sample-production-a');
  assert.equal((await config(two.KUBECONFIG))['current-context'], 'sample-production-b');
  assert.equal((await config(one.KUBECONFIG)).contexts.find(c => c.name.endsWith('-a')).context.namespace, 'first-inline');
  const nativeSSH = command('env', [`BARTL_SSH_CONFIG=${path.join(installation, 'ssh.config')}`, 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']);
  assert.match(nativeSSH, /hostname 192.0.2.10/);
  assert.match(nativeSSH, /stricthostkeychecking true/);
  assert.match(nativeSSH, /hostkeyalgorithms ssh-ed25519/);
  assert.match(nativeSSH, /identityfile .*administrator.pub/);
  assert.doesNotMatch(command('env', ['-u', 'BARTL_SSH_CONFIG', 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']), /hostname 192.0.2.10/);
  assert.equal(await fs.readFile(path.join(installation, 'applications/app/repository/ca.crt'), 'utf8'),
    await fs.readFile(path.join(installation, 'applications/other/repository/ca.crt'), 'utf8'));
  assert.match(await fs.readFile(path.join(installation, 'applications/app/protected/ssh_known_hosts'), 'utf8'), /^\[git.example.invalid\]:2222 ssh-ed25519 /);
  await fs.writeFile(path.join(temporary, 'deny'), '');
  const deniedInline = await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.deepEqual((await config(deniedInline.KUBECONFIG)).contexts, []);
  assert.equal(deniedInline.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'));
  assert.match(command('env', [`BARTL_SSH_CONFIG=${deniedInline.BARTL_SSH_CONFIG}`, 'ssh', '-G', '-F', deniedInline.BARTL_SSH_CONFIG, 'c1n1']), /hostname 192.0.2.10/);
  await fs.rm(path.join(temporary, 'deny'));
  await fs.rm(path.join(installation, 'administrator.pub'));
  await fs.rm(path.join(installation, 'clusters/a/base/ssh.config'));
  await fs.rm(path.join(installation, 'clusters/a/base/known_hosts'));
  await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.match(command('ssh', ['-G', '-F', path.join(installation, 'clusters/a/base/ssh.config'), 'a-node1']), /hostname 192.0.2.10/);
  for (const invalidAccess of [
    { ...record.clusters.a.kubeconfig.access, namespace: false },
    { ...record.clusters.a.kubeconfig.access, interactiveMode: null },
    { ...record.clusters.a.kubeconfig.access, token: 'FORBIDDEN-EMBEDDED' },
  ]) {
    const saved = record.clusters.a.kubeconfig.access;
    record.clusters.a.kubeconfig.access = invalidAccess;
    await writeRecord();
    const refused = await first.run('direnv reload; eval "$(direnv export bash)"');
    assert.deepEqual((await config(refused.KUBECONFIG)).contexts, [], 'invalid inline access fails closed');
    assert.equal(refused.BARTL_SSH_CONFIG, path.join(installation, 'ssh.config'), 'SSH survives invalid Kubernetes inputs');
    record.clusters.a.kubeconfig.access = saved;
  }
  const savedSSH = record.sshAccess;
  delete record.sshAccess;
  await writeRecord();
  await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.doesNotMatch(command('env', [`BARTL_SSH_CONFIG=${path.join(installation, 'ssh.config')}`, 'ssh', '-G', '-F', path.join(installation, 'ssh.config'), 'c1n1']),
    /hostname 192.0.2.10/, 'removing inventory bindings cannot revive generated SSH aliases as legacy access');
  record.sshAccess = savedSSH;
  record.sshAccess.endpoints.guest.aliases = 'c1n1';
  await writeRecord();
  const invalidSSH = await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.equal(invalidSSH.BARTL_SSH_CONFIG, undefined, 'malformed alias collection cannot expose SSH bindings');
  record.sshAccess.endpoints.guest.aliases = ['c1n1', 'a-node1'];
  await writeRecord();
  await first.run('direnv reload; eval "$(direnv export bash)"');
  const generatedIdentity = path.join(installation, 'administrator.pub');
  const protectedBefore = await fs.readFile(personal, 'utf8');
  await fs.rm(generatedIdentity);
  await fs.symlink(personal, generatedIdentity);
  const refusedSSH = await first.run('direnv reload; eval "$(direnv export bash)"');
  assert.equal(refusedSSH.BARTL_SSH_CONFIG, undefined, 'unsafe output cannot expose stale root SSH');
  assert.equal(await fs.readFile(personal, 'utf8'), protectedBefore, 'public projection must not follow symlink output');
  await fs.rm(generatedIdentity);
  const outside = await first.enter(temporary);
  assert.equal(outside.KUBECONFIG, personal);
  assert.equal(outside.PASSWORD_STORE_DIR, '/personal/store');
  assert.equal(outside.BARTL_SSH_CONFIG, undefined);
  for await (const entry of await fs.readdir(temporary, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.parentPath.includes('base-k3s-')) continue;
    const bytes = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8');
    assert.ok(!bytes.includes('SYNTHETIC-NEVER-WRITE-THIS-TOKEN'));
    assert.ok(!bytes.includes('FORBIDDEN-EMBEDDED'));
  }
  assert.ok(!terminals.some(item => item.diagnostics().includes('SYNTHETIC-NEVER-WRITE-THIS-TOKEN')));
  console.log('PASS: native public profiles, real two-shell direnv isolation, subdirectory/reload persistence, caller token inheritance, explicit package metadata, fail-closed validation/decryption, safe orphan GC and secret-free output.');
} finally {
  for (const item of terminals) item.close();
  for (const child of gcChildren) child.kill();
  await fs.rm(temporary, { recursive: true, force: true });
}
