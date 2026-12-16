import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const source = readFileSync(new URL('../installation.envrc', import.meta.url), 'utf8');
// Native builds differ in ~ expansion; never load the operator's real user config.
const isolated = source.replace('Include ~/.ssh/config', '# User configuration omitted in this fixture');
const projections = isolated.slice(isolated.indexOf('base_public_paths()'), isolated.indexOf('# A failing .envrc'));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const record = () => ({ schemaVersion: 1, customer: 'sample', installation: 'test', dns: { root: 'example.invalid' },
  sshAccess: { endpoints: {
    first: { owner: { kind: 'vm', id: 'one' }, aliases: ['c1n1', 'cluster-1-node1'], host: '192.0.2.10', user: 'debian' },
    second: { owner: { kind: 'vm', id: 'two' }, aliases: ['c2n1'], host: '192.0.2.20', user: 'root' },
  } } });
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'base-ssh-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installation = join(root, 'customer installation');
  mkdirSync(installation);
  const values = join(installation, 'installation.yaml');
  writeFileSync(values, JSON.stringify(record()));
  const env = { ...process.env, WORK_DIR: installation, VALUES: values,
    DIRENV_CONFIG: join(root, 'direnv-config'), XDG_DATA_HOME: join(root, 'data'), TMPDIR: `${root}/` };
  for (const key of Object.keys(env)) if (key.startsWith('DIRENV_') && key !== 'DIRENV_CONFIG') delete env[key];
  const run = script => spawnSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: root, env, encoding: 'utf8' });
  const refresh = `${projections}\nbase_public_paths && base_public_ssh`;
  return { root, installation, values, env, run, refresh };
}
const success = result => assert.equal(result.status, 0, result.stderr);

test('direct SSH projection is atomic, checked, checkout-local and independent of selection', t => {
  const f = fixture(t);
  const config = join(f.installation, 'ssh.config');
  const knownHosts = join(f.installation, 'known_hosts');
  writeFileSync(knownHosts, 'retained native trust\n');
  success(f.run(f.refresh));
  const original = readFileSync(config, 'utf8');
  assert.match(source, /Match all\\nInclude ~\/\.ssh\/config\\n/);
  assert.doesNotMatch(original, /BARTL_SSH_CONFIG|IdentityFile|IdentitiesOnly/);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  const effective = host => {
    const result = spawnSync('ssh', ['-G', '-F', config, host], { env: { ...f.env, BARTL_SSH_CONFIG: '/missing/ignored' }, encoding: 'utf8' });
    success(result);
    return result.stdout;
  };
  assert.match(effective('c1n1'), /^hostname 192\.0\.2\.10$/m);
  assert.match(effective('c2n1'), /^hostname 192\.0\.2\.20$/m);
  assert.ok(effective('ordinary.example.invalid').includes(`userknownhostsfile ${knownHosts}`));
  assert.match(effective('c333n444'), /^proxycommand \/usr\/bin\/false$/m);
  assert.match(effective('c333n444'), /^hostname installation-alias-unavailable\.invalid$/m);
  assert.match(effective('canary'), /^hostname canary$/m, 'only numeric reserved aliases are denied');
  for (const injected of [
    `jq() { if [ "\${!#}" = '.endpoints[]' ]; then command jq "$@"; return 1; fi; command jq "$@"; }`,
    `jq() { if [ "\${!#}" = '.host' ]; then local input; input=$(cat); [[ "$input" != *192.0.2.20* ]] || return 1; command jq "$@" <<< "$input"; else command jq "$@"; fi; }`,
    `printf() { if [[ "\${1:-}" == 'Host %s'* ]]; then builtin printf 'partial output'; return 1; fi; builtin printf "$@"; }`,
    `mv() { return 1; }`,
    `mktemp() { return 1; }`,
  ]) {
    assert.notEqual(f.run(`${projections}\n${injected}\nbase_public_paths && base_public_ssh`).status, 0);
    assert.equal(readFileSync(config, 'utf8'), original, 'failed extraction/write/rename never publishes partial output');
    assert.equal(readdirSync(f.installation).some(file => file.startsWith('.ssh.config.')), false, 'failed generation removes its temporary file');
  }
  success(f.run(`${projections}\nbase_public_ssh & first=$!; base_public_ssh & second=$!; wait "$first"; wait "$second"`));
  assert.equal(readFileSync(config, 'utf8'), original, 'parallel shell generations publish complete identical projections');
  assert.equal(readFileSync(knownHosts, 'utf8'), 'retained native trust\n');
  const marker = join(f.root, 'marker');
  const malicious = record();
  malicious.sshAccess.endpoints.first.aliases = ['c1n1\n', 'ProxyCommand', 'touch', 'marker'];
  writeFileSync(f.values, JSON.stringify(malicious));
  assert.notEqual(f.run(f.refresh).status, 0, 'newline-ended alias cannot inject a ProxyCommand through Host joining');
  assert.equal(readFileSync(config, 'utf8'), original, 'malicious aliases never replace the previous complete config');
  assert.doesNotMatch(effective('c1n1'), /^proxycommand touch marker$/m);
  assert.equal(existsSync(marker), false, 'the injected marker command never executes');
  for (const candidate of [
    { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, aliases: 'c1n1' } } } },
    { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, host: 'bad\nHost *' } } } },
    ...['\n', '\r', '\r\n'].flatMap(ending => [
      { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, aliases: [`c1n1${ending}`] } } } },
      { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, host: `192.0.2.10${ending}` } } } },
      { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, user: `debian${ending}` } } } },
      { sshAccess: { endpoints: { bad: { ...record().sshAccess.endpoints.first, privateKeyFile: `/independent/key${ending}` } } } },
    ]),
  ]) {
    writeFileSync(f.values, JSON.stringify(candidate));
    assert.notEqual(f.run(f.refresh).status, 0);
    assert.equal(readFileSync(config, 'utf8'), original);
  }
  rmSync(f.values);
  assert.notEqual(f.run(f.refresh).status, 0, 'missing inventory cannot regenerate or truncate');
  assert.equal(readFileSync(config, 'utf8'), original);
  writeFileSync(f.values, JSON.stringify(record()));
  rmSync(config);
  symlinkSync(knownHosts, config);
  assert.notEqual(f.run(f.refresh).status, 0, 'symlink destination is rejected');
  assert.equal(readFileSync(knownHosts, 'utf8'), 'retained native trust\n');
});

test('direnv selects only successful generation, reloads, restores and rebinds moved checkouts', t => {
  const f = fixture(t);
  const writeLoader = directory => writeFileSync(join(directory, '.envrc'), isolated);
  writeLoader(f.installation);
  const allow = directory => success(spawnSync('direnv', ['allow', directory], { env: f.env, encoding: 'utf8' }));
  allow(f.installation);
  const select = `eval "$(direnv export bash)"; printf '%s\\n' "\${BARTL_SSH_CONFIG-unset}"`;
  const previous = '/prior independent/config';
  f.env.BARTL_SSH_CONFIG = previous;
  const lifecycle = f.run(`cd ${quote(f.installation)}\n${select}\nrm ssh.config\nsleep 1.1\ndirenv reload\n${select}\ncd ${quote(f.root)}\n${select}`);
  success(lifecycle);
  assert.deepEqual(lifecycle.stdout.trim().split('\n'), [join(f.installation, 'ssh.config'), join(f.installation, 'ssh.config'), previous]);
  const watched = f.run(`cd ${quote(f.installation)}\n${select}\nsleep 1.1\nyq -i '.sshAccess.endpoints.first.host = "192.0.2.30"' installation.yaml\n${select}`);
  success(watched);
  assert.match(readFileSync(join(f.installation, 'ssh.config'), 'utf8'), /HostName 192\.0\.2\.30/,
    'inventory watch regenerates without an explicit reload');
  const valid = readFileSync(join(f.installation, 'ssh.config'), 'utf8');
  writeFileSync(f.values, '{malformed');
  const invalid = f.run(`cd ${quote(f.installation)}\n${select}`);
  success(invalid);
  assert.equal(invalid.stdout.trim(), 'unset', 'invalid inventory disables inherited/stale selection');
  assert.equal(readFileSync(join(f.installation, 'ssh.config'), 'utf8'), valid, 'last complete file is not selected after failure');
  rmSync(f.values);
  const missing = f.run(`cd ${quote(f.installation)}\n${select}`);
  success(missing);
  assert.equal(missing.stdout.trim(), 'unset');
  writeFileSync(f.values, JSON.stringify(record()));
  const moved = join(f.root, 'moved checkout with spaces');
  renameSync(f.installation, moved);
  allow(moved);
  const rebound = f.run(`cd ${quote(moved)}\n${select}`);
  success(rebound);
  assert.equal(rebound.stdout.trim(), join(moved, 'ssh.config'));
  assert.ok(readFileSync(join(moved, 'ssh.config'), 'utf8').includes(`UserKnownHostsFile "${moved}/known_hosts"`));
  assert.ok(!readFileSync(join(moved, 'ssh.config'), 'utf8').includes(f.installation));
});
