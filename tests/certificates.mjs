import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';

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
