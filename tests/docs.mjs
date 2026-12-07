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
assert.match(common, /sudo -n cat \/etc\/rancher\/k3s\/k3s\.yaml/);
assert.match(common, /observed\.api\.endpoint/);
assert.match(common, /bash -s; fi" <<'REMOTE'/);
assert.doesNotMatch(common, /exec bash -l|exec sudo -n env[^\n]*bash -l/);
assert.match(common, /eval "\$\(direnv export bash\)"/);
const qualification = read('docs/qualification.md');
for (const required of ['rollout restart deployment/storage', 'echo-isolation',
  'X-Real-Ip:', 'X-Forwarded-For:', 'env -i HOME=', 'systemctl reboot',
  'test "$BOOT_AFTER" != "$BOOT_BEFORE"', 'wait --for=delete "pv/$PV"']) {
  assert.ok(qualification.includes(required), `Missing executable qualification check: ${required}`);
}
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
