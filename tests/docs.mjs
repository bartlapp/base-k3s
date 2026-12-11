import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = ['README.md', ...readdirSync(resolve(root, 'docs'))
  .filter(file => file.endsWith('.md')).map(file => `docs/${file}`)];
const read = file => readFileSync(resolve(root, file), 'utf8');
const headings = text => {
  const counts = new Map();
  const result = new Set();
  // Ignore fenced shell/YAML contents when deriving Markdown heading anchors.
  const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  for (const match of prose.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = match[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/ /g, '-');
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    result.add(count ? `${base}-${count}` : base);
  }
  for (const match of text.matchAll(/<a\s+(?:id|name)=["']([^"']+)["']/g)) result.add(match[1]);
  return result;
};

let blocks = 0;
let links = 0;
for (const file of files) {
  const text = read(file);
  for (const match of text.matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)) {
    blocks++;
    const result = spawnSync('bash', ['-n'], { input: match[1], encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}, Bash block ${blocks}: ${result.stderr}`);
  }
  for (const match of text.matchAll(/\[[^\]\n]+\]\(([^\s)]+)\)/g)) {
    const href = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const [path, fragment] = href.split('#');
    const target = path ? resolve(root, dirname(file), decodeURIComponent(path)) : resolve(root, file);
    assert.ok(existsSync(target), `${file}: missing local link ${href}`);
    if (fragment && target.endsWith('.md')) {
      assert.ok(headings(readFileSync(target, 'utf8')).has(decodeURIComponent(fragment)),
        `${file}: missing anchor ${href}`);
    }
    links++;
  }
}

const entry = headings(read('README.md'));
for (const anchor of ['get-the-base-recipe', 'register-the-hetzner-project', 'define-the-new-cluster', 'prepare-ssh-access', 'install-k3s', 'enable-workstation-access', 'install-certificate-management', 'verify-the-base', 'retain-access-and-continue', 'remove-the-selected-cluster']) {
  assert.ok(entry.has(anchor), `Missing compatibility anchor ${anchor}`);
}
const common = read('docs/k3s.md');
assert.doesNotMatch(common, /\b(?:hcloud|qm|pvesh|pveum|pvesm)\b/, 'Common procedure must contain no provider CLI');
assert.match(common, /v1\.36\.5\+k3s1/);
assert.match(common, /v1\.21\.3/);
assert.match(common, /externalTrafficPolicy: Local/);
assert.match(common, /KUBE-ROUTER-FORWARD/);
assert.match(common, /--node-name "\$\(hostname -s\)"/);
assert.match(common, /sudo -n cat \/etc\/rancher\/k3s\/k3s\.yaml/);
assert.match(common, /observed\.api\.endpoint/);
const firstAccess = common.slice(common.indexOf('## Enable workstation access'), common.indexOf('## Install certificate management'));
assert.match(firstAccess, /export KUBECONFIG="\$RETAINED_KUBECONFIG"/,
  'Bootstrap must explicitly select first access even when other clusters have public access');
assert.match(firstAccess, /> "\$RETAINED_KUBECONFIG\.new"/,
  'First-access credentials must not overwrite the generated public working config');
assert.match(firstAccess, /ACCESS_CLUSTER_DIRECTORY="\$WORK_DIR\/clusters\/\$CLUSTER_ID"/,
  'Preserve the selected cluster before root activation clears command metadata');
assert.match(firstAccess, /cd "\$ACCESS_CLUSTER_DIRECTORY"/,
  'Two-store first access must hand back to the preserved cluster scope');
assert.match(firstAccess, /#retain-first-or-existing-native-access/,
  'Fresh two-store provisioning must retain inline access before the common installation continues');
for (const anchor of ['prepare-dns-01-issuance', 'prepare-an-application-certificate', 'check-renewal-and-endpoint-adoption', 'remove-application-certificate']) {
  assert.ok(headings(common).has(anchor), `Missing certificate handoff ${anchor}`);
}
assert.match(common, /https:\/\/yxwuxuanl\.github\.io\/cert-manager-lego-webhook\//);
assert.match(common, /test "\$WEBHOOK_VERSION" = 1\.6\.2/);
assert.match(common, /--from-file=HOSTINGDE_API_KEY=<\(printf %s "\$HOSTINGDE_API_KEY"\)/);
assert.doesNotMatch(common, /DESEC_TOKEN|UNITED_DOMAINS_DNS|ionos-secret|apiKeySecretRef/);
assert.match(common, /cmctl renew "\$TLS_SECRET"/);
assert.match(common, /curl --cacert "\$CLIENT_CA_BUNDLE" --silent --show-error --output \/dev\/null \\\n\s+--write-out '%\{certs\}' "https:\/\/\$TLS_HOST\/" \| openssl x509 -noout -serial/);
assert.match(common, /curl 7\.88 or newer with a TLS backend supporting/);
assert.match(common, /test "\$NEW_SERIAL" != "\$OLD_SERIAL"/);
assert.match(common, /test "\$ENDPOINT_SERIAL" = "\$NEW_SERIAL"/);
const renewal = common.split('## Check renewal and endpoint adoption\n')[1];
assert.doesNotMatch(renewal, /openssl s_client|curl[^\n]*--fail/);
assert.ok([...renewal.matchAll(/```bash\n([\s\S]*?)```/g)].slice(0, 2)
  .every(match => match[1].startsWith('set -euo pipefail\n')),
  'Both renewal blocks explicitly stop on pipeline errors');
assert.doesNotMatch(common, /tlsManaged|tls\.managed|tls\.acmeServer/);
const removal = common.split('## Remove application certificate\n')[1];
assert.match(removal, /delete "certificate\/\$TLS_SECRET" --wait=true/,
  'Certificate retirement deletes only the selected Certificate');
assert.match(removal, /get certificaterequests,orders,challenges -o yaml/,
  'Certificate retirement keeps dependent cleanup visible');
assert.match(removal, /dig @"\$server".*TXT \+norecurse/);
assert.match(removal, /dig @"\$resolver" "_acme-challenge\.\$TLS_HOST" TXT \+noall/);
assert.match(read('README.md'), /docs\/k3s\.md#remove-application-certificate/,
  'Provider removal must follow the certificate cleanup checkpoint');
const serviceDNS = read('README.md').split('## Remove unused service DNS assignments\n')[1]
  .split('## Remove the selected cluster\n')[0];
assert.ok(entry.has('remove-unused-service-dns-assignments'));
assert.match(serviceDNS, /DNS_RETIRED_VALUE/,
  'Service DNS cleanup selects the exact retired value, not just a hostname');
assert.match(serviceDNS, /dig @"\$server" "\$DNS_HOST" "\$DNS_TYPE" \+norecurse/);
assert.match(serviceDNS, /dig @"\$resolver" "\$DNS_HOST" "\$DNS_TYPE" \+noall/);
assert.doesNotMatch(serviceDNS, /VM_ID|CLUSTER_ID|operations\.dns/,
  'Standalone service DNS cleanup must not require Base VM or optional operation records');
const proxmox = read('docs/proxmox.md');
assert.match(proxmox, /imageSHA512/);
assert.match(proxmox, /sha512sum -c -/);
assert.match(proxmox, /smbiosUUID/);
assert.match(proxmox, /--ciuser debian/);
assert.match(proxmox, /--balloon 0/);
assert.match(proxmox, /--onboot 0/);
assert.doesNotMatch(proxmox, /--boot order=scsi0 --onboot 1/);
assert.match(proxmox, /qm set '\$REQUESTED_VMID' --onboot 1/);
assert.ok(proxmox.indexOf('## Verify guest access and hand over') >= 0);
assert.ok(proxmox.indexOf("qm set '$REQUESTED_VMID' --onboot 1") >
  proxmox.indexOf('## Verify guest access and hand over'),
  'Automatic startup follows guest preparation checks');
assert.doesNotMatch(proxmox, /qm destroy[^\n]*(?:--purge|--destroy-unreferenced-disks)/);
console.log(`Documentation checks passed: ${blocks} Bash blocks, ${links} local links, compatibility anchors and shared-profile boundaries.`);
