import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, symlinkSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const procedure = readFileSync(new URL('../docs/k3s.md', import.meta.url), 'utf8');
const discovery = [
  'Prepare an application certificate',
  'Check renewal and endpoint adoption',
  'Remove application certificate',
].map(heading => {
  const section = procedure.split(`## ${heading}\n`)[1]?.split('\n## ')[0];
  const snippet = section?.match(/^CERT_DNS_ZONE=.+\ntest -n "\$CERT_DNS_ZONE"/m)?.[0];
  assert.ok(snippet, `Missing DNS authority discovery in ${heading}`);
  return snippet;
});

test('issuance, renewal and retirement preserve the caller DNS zone', () => {
  for (const snippet of discovery) {
    for (const existing of [true, false]) {
      const script = `${existing ? 'DNS_ZONE=example.org' : 'unset DNS_ZONE'}
TLS_HOST=login.example.org
before="\${DNS_ZONE-unset}"
dig() { printf '%s\\n' 'example.org. 600 IN SOA ns1.example.org. hostmaster.example.org. 1 2 3 4 5'; }
${snippet}
test "$CERT_DNS_ZONE" = example.org.
test "\${DNS_ZONE-unset}" = "$before"
if [ "$before" != unset ]; then
  subname=\${TLS_HOST%."$DNS_ZONE"}
  test "$subname" = login
  test "$subname.$DNS_ZONE" = "$TLS_HOST"
fi`;
      const result = spawnSync('bash', ['-ec', script], {encoding: 'utf8', env: {PATH: process.env.PATH}});
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test('absent DNS authority stops the certificate check', () => {
  for (const snippet of discovery) {
    const result = spawnSync('bash', ['-ec', `TLS_HOST=login.example.org; dig() { :; }; ${snippet}`], {encoding: 'utf8', env: {PATH: process.env.PATH}});
    assert.notEqual(result.status, 0);
  }
});

test('literal certificate inspection exposes SAN with native OpenSSL and macOS LibreSSL', () => {
  const section = procedure.split('## Prepare an application certificate\n')[1].split('\n## ')[0];
  const snippet = section.match(/^kubectl --context "\$KUBE_CONTEXT" -n "\$NS" get secret "\$TLS_SECRET" \\\n[\s\S]*?openssl x509[^\n]*/m)?.[0];
  assert.ok(snippet, 'inspect the actual documented certificate pipeline');
  const binaries = ['openssl'];
  if (process.platform === 'darwin' && existsSync('/usr/bin/openssl')) binaries.push('/usr/bin/openssl');
  const directory = mkdtempSync(join(tmpdir(), 'base-certificate-inspection-'));
  try {
    const config = join(directory, 'request.conf');
    const cert = join(directory, 'certificate.pem');
    writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=fixture.example.invalid\n[extensions]\nsubjectAltName=DNS:fixture.example.invalid\n');
    for (const binary of binaries) {
      const generated = spawnSync(binary, ['req', '-new', '-newkey', 'rsa:2048', '-x509',
        '-days', '1', '-nodes', '-config', config, '-keyout', join(directory, 'key.pem'), '-out', cert],
      {encoding: 'utf8'});
      assert.equal(generated.status, 0, `${binary}: ${generated.stderr}`);
      const result = spawnSync('bash', ['-c', `set -euo pipefail
openssl() { command "$FIXTURE_OPENSSL" "$@"; }
kubectl() { openssl base64 -A -in "$FIXTURE_CERT"; }
${snippet}`], {encoding: 'utf8', env: {PATH: process.env.PATH,
        FIXTURE_OPENSSL: binary, FIXTURE_CERT: cert, KUBE_CONTEXT: 'fixture', NS: 'fixture', TLS_SECRET: 'fixture'}});
      assert.equal(result.status, 0, `${binary}: ${result.stderr}`);
      assert.match(result.stdout, /X509v3 Subject Alternative Name:[\s\S]*DNS:fixture\.example\.invalid/);
      assert.doesNotMatch(result.stdout, /PRIVATE KEY/);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

const runShell = (script, env) => new Promise((resolve, reject) => {
  const child = spawn('bash', ['-c', script], {env, timeout: 15000});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  child.on('error', reject);
  child.on('close', (status, signal) => resolve({status, signal, stdout, stderr}));
});

test('literal renewal block verifies a real HTTPS connection and rejects unsafe endpoint evidence', async t => {
  const renewal = procedure.split('## Check renewal and endpoint adoption\n')[1];
  const snippet = [...renewal.matchAll(/```bash\n([\s\S]*?)```/g)][1]?.[1];
  assert.ok(snippet, 'execute the documented post-renewal block without rewriting it');
  assert.ok(snippet.startsWith('set -euo pipefail\n'));
  const directory = mkdtempSync(join(tmpdir(), 'base-renewal-https-'));
  const binaries = ['openssl'];
  if (process.platform === 'darwin') {
    assert.ok(existsSync('/usr/bin/openssl'), 'macOS regression requires native LibreSSL');
    assert.match(spawnSync('/usr/bin/openssl', ['version'], {encoding: 'utf8'}).stdout, /LibreSSL/);
    binaries.push('/usr/bin/openssl');
  }
  const servers = [];
  try {
    const generate = args => {
      const result = spawnSync('openssl', args, {encoding: 'utf8'});
      assert.equal(result.status, 0, result.stderr);
    };
    const ca = join(directory, 'ca.pem');
    const caKey = join(directory, 'ca.key');
    const caConfig = join(directory, 'ca.conf');
    writeFileSync(caConfig, '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=Session renewal fixture CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
    generate(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
      '-config', caConfig, '-keyout', caKey, '-out', ca]);
    const hostname = 'renewal.fixture.invalid';
    const issue = (name, dnsName, serial) => {
      const key = join(directory, `${name}.key`);
      const cert = join(directory, `${name}.pem`);
      const request = join(directory, `${name}.csr`);
      const extensions = join(directory, `${name}.conf`);
      writeFileSync(extensions, `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${dnsName}\n`);
      generate(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${dnsName}`,
        '-keyout', key, '-out', request]);
      generate(['x509', '-req', '-in', request, '-CA', ca, '-CAkey', caKey,
        '-set_serial', String(serial), '-days', '1', '-extfile', extensions, '-out', cert]);
      return {key, cert};
    };
    const renewed = issue('renewed', hostname, 2);
    const stale = issue('stale', hostname, 3);
    const wrongHostname = issue('wrong-hostname', 'other.fixture.invalid', 4);
    const requests = [];
    let truncateResponse = false;
    const listen = async leaf => {
      const server = createServer({key: readFileSync(leaf.key), cert: readFileSync(leaf.cert)}, (request, response) => {
        requests.push({host: request.headers.host, sni: request.socket.servername});
        response.writeHead(401, {'Content-Length': truncateResponse ? '100' : '0', Connection: 'close'});
        response.end();
      });
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return String(server.address().port);
    };
    const goodPort = await listen(renewed);
    const stalePort = await listen(stale);
    const wrongHostnamePort = await listen(wrongHostname);
    for (const [index, binary] of binaries.entries()) {
      await t.test(binary, async t => {
        // Select a real x509 executable through PATH; only kubectl supplies fixture data.
        const bin = join(directory, `bin-${index}`);
        mkdirSync(bin);
        const executable = binary.startsWith('/') ? binary :
          spawnSync('bash', ['-c', 'command -v openssl'], {encoding: 'utf8'}).stdout.trim();
        symlinkSync(executable, join(bin, 'openssl'));
        const serial = spawnSync(executable, ['x509', '-in', renewed.cert, '-noout', '-serial'], {encoding: 'utf8'});
        assert.equal(serial.status, 0, serial.stderr);
        const environment = {PATH: `${bin}:${process.env.PATH}`, FIXTURE_CERT: renewed.cert,
          KUBE_CONTEXT: 'fixture', NS: 'fixture', TLS_SECRET: 'fixture', TLS_HOST: hostname,
          CLIENT_CA_BUNDLE: ca, OLD_SERIAL: 'serial=01', FIXTURE_PORT: goodPort};
        const script = `kubectl() { openssl base64 -A -in "$FIXTURE_CERT"; }
# Route real curl to this session's ephemeral TLS listener, without DNS or trust-store changes.
# Fault cases override only write-out formatting after a real verified HTTPS request.
curl() {
  if [ "\${FIXTURE_WRITEOUT+x}" = x ]; then
    set -- "$@" --write-out "$FIXTURE_WRITEOUT"
  fi
  command curl --disable --noproxy '*' --connect-to "$TLS_HOST:443:127.0.0.1:$FIXTURE_PORT" "$@"
}
trap 'printf "ENDPOINT_EVIDENCE %s\\n" "\${ENDPOINT_SERIAL-unset}" >&2' EXIT
${snippet}
printf 'ACCEPTED %s\\n' "$ENDPOINT_SERIAL"`;
        const cases = [
          {name: 'trusted matching certificate with HTTP 401', accepted: true, request: true},
          {name: 'unchanged Secret serial', env: {OLD_SERIAL: serial.stdout.trim()}, request: false},
          {name: 'wrong DNS SAN', env: {FIXTURE_PORT: wrongHostnamePort}, request: false, error: /curl: \(60\)/},
          {name: 'untrusted certificate', env: {CLIENT_CA_BUNDLE: wrongHostname.cert}, request: false, error: /curl: \(60\)/},
          {name: 'different endpoint serial', env: {FIXTURE_PORT: stalePort}, request: true},
          {name: 'missing certificate output', env: {FIXTURE_WRITEOUT: ''}, request: true, error: /certificate/i},
          {name: 'malformed certificate output', env: {FIXTURE_WRITEOUT: '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----\n'}, request: true, error: /certificate/i},
          {name: 'unsupported certificate output', env: {FIXTURE_WRITEOUT: '%{fixture_unsupported_certs}'}, request: true, error: /certificate/i},
          {name: 'curl fails after receiving a valid certificate', truncated: true, request: true, error: /curl: \(18\)/},
        ];
        for (const scenario of cases) {
          await t.test(scenario.name, async () => {
            truncateResponse = Boolean(scenario.truncated);
            const before = requests.length;
            const result = await runShell(script, {...environment, ...scenario.env});
            assert.equal(result.signal, null, `${scenario.name}: ${result.stderr}`);
            if (scenario.accepted) {
              assert.equal(result.status, 0, result.stderr);
              assert.equal(result.stdout.trim(), `ACCEPTED ${serial.stdout.trim()}`);
            } else {
              assert.notEqual(result.status, 0, `${scenario.name} must fail closed`);
              assert.doesNotMatch(result.stdout, /ACCEPTED/);
              if (scenario.error) assert.match(result.stderr, scenario.error);
              if (scenario.truncated) {
                assert.ok(result.stderr.includes(`ENDPOINT_EVIDENCE ${serial.stdout.trim()}`),
                  'pipefail rejects curl failure even when x509 parsed the correct serial');
              }
            }
            assert.equal(requests.length - before, scenario.request ? 1 : 0,
              'Transport cases use real TLS; verification errors never reach HTTP');
            if (scenario.request) {
              assert.deepEqual(requests.at(-1), {host: hostname, sni: hostname});
            }
          });
        }
      });
    }
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(directory, {recursive: true, force: true});
  }
});
