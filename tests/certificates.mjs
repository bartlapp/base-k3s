import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const procedure = readFileSync(new URL('../docs/k3s.md', import.meta.url), 'utf8');
const discovery = [...procedure.matchAll(/^CERT_DNS_ZONE=.+\ntest -n "\$CERT_DNS_ZONE"/gm)].map(match => match[0]);

test('issuance and fresh-shell renewal preserve the caller DNS zone', () => {
  assert.equal(discovery.length, 2);
  assert.equal((procedure.match(/for server in \$\(dig \+short "\$CERT_DNS_ZONE" NS\)/g) || []).length, 2);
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
      const renewal = procedure.split('## Check renewal and endpoint adoption\n')[1];
      const renewalSnippet = [...renewal.matchAll(/```bash\n([\s\S]*?)```/g)][1][1];
      const environment = {PATH: process.env.PATH, FIXTURE_OPENSSL: binary, FIXTURE_CERT: cert,
        KUBE_CONTEXT: 'fixture', NS: 'fixture', TLS_SECRET: 'fixture',
        TLS_HOST: 'fixture.example.invalid', CLIENT_CA_BUNDLE: cert, OLD_SERIAL: 'serial=old'};
      const renewalScript = `set -euo pipefail
openssl() {
  if [ "$1" = s_client ]; then
    test "$*" = "s_client -connect $TLS_HOST:443 -servername $TLS_HOST -verify_return_error -CAfile $CLIENT_CA_BUNDLE"
    cat "$FIXTURE_CERT"
  elif [ "\${FIXTURE_MISMATCH:-0}" = 1 ] && [ "$*" = "x509 -noout -serial" ]; then
    input=$(cat)
    if [ -n "$input" ]; then printf '%s\\n' serial=endpoint; else printf '%s\\n' serial=secret; fi
  else
    command "$FIXTURE_OPENSSL" "$@"
  fi
}
kubectl() {
  if [ "\${FIXTURE_MISMATCH:-0}" = 1 ]; then return; fi
  openssl base64 -A -in "$FIXTURE_CERT"
}
curl() {
  test "$*" = "--cacert $CLIENT_CA_BUNDLE --silent --show-error --output /dev/null https://$TLS_HOST/"
  return "\${FIXTURE_CURL_STATUS:-0}"
}
${renewalSnippet}`;
      const renewed = spawnSync('bash', ['-c', renewalScript], {encoding: 'utf8', env: environment});
      assert.equal(renewed.status, 0, `${binary}: ${renewed.stderr}`);
      const rejectedTLS = spawnSync('bash', ['-c', renewalScript], {encoding: 'utf8',
        env: {...environment, FIXTURE_CURL_STATUS: '60'}});
      assert.notEqual(rejectedTLS.status, 0, 'chain/hostname verification failure stops acceptance');
      const staleEndpoint = spawnSync('bash', ['-c', renewalScript], {encoding: 'utf8',
        env: {...environment, FIXTURE_MISMATCH: '1'}});
      assert.notEqual(staleEndpoint.status, 0, 'a different endpoint serial stops acceptance');
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
