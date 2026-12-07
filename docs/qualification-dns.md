# Temporary qualification DNS

This optional deSEC procedure supplies one unique A endpoint for either provider's [live qualification](qualification.md). It is not part of ordinary cluster installation. Use Node.js 22 and `dig`, an authorized `DESEC_FKE_SYSTEMS_ROOT` process environment variable, and workstation Bash in the retained cluster directory. Keep the chosen name with the private run output until cleanup. Do not print or save the token.

Choose the unused run label once; derive the actual IPv4 from the retained API endpoint rather than inventing a target:

```bash
export DNS_SUBNAME=base-qualification-change-to-unique-run
export QUALIFICATION_HOST="$DNS_SUBNAME.acme.fke.systems"
API_ENDPOINT=$(yq -er '.clusters[strenv(CLUSTER_ID)].observed.api.endpoint' "$VALUES")
export QUALIFICATION_IPV4=${API_ENDPOINT#https://}
export QUALIFICATION_IPV4=${QUALIFICATION_IPV4%:6443}
```

### Publish the temporary endpoint

For `acme.fke.systems`, follow the existing [deSEC record interface](https://desec.readthedocs.io/en/latest/dns/rrsets.html). Supply the authorized `DESEC_FKE_SYSTEMS_ROOT` process environment variable without printing it. The following in-process HTTPS calls inspect the live zone and RRsets, refuse an occupied name, and create only this run's A RRset. They do not change unrelated names, delegation, DS records or credentials.

```bash
node <<'JS'
(async () => {
  const {DESEC_FKE_SYSTEMS_ROOT: token, DNS_SUBNAME: subname, QUALIFICATION_IPV4: address} = process.env;
  if (!token || !subname || !address) throw new Error('Missing DNS inputs');
  const base = 'https://desec.io/api/v1/domains/acme.fke.systems/';
  const headers = {Authorization: `Token ${token}`, 'Content-Type': 'application/json'};
  const zoneResponse = await fetch(base, {headers, signal: AbortSignal.timeout(15000)});
  if (!zoneResponse.ok) throw new Error(`Zone HTTP ${zoneResponse.status}`);
  const zone = await zoneResponse.json();
  console.log(JSON.stringify({name: zone.name, minimum_ttl: zone.minimum_ttl}));
  const response = await fetch(base + 'rrsets/', {headers, signal: AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(`RRsets HTTP ${response.status}`);
  const rrsets = await response.json();
  if (rrsets.some(rrset => rrset.subname === subname)) throw new Error('DNS name occupied');
  const created = await fetch(base + 'rrsets/', {
    method: 'POST', headers, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({subname, type: 'A', ttl: Math.max(3600, zone.minimum_ttl), records: [address]}),
  });
  if (!created.ok) throw new Error(`Create HTTP ${created.status}; reread before retry`);
  console.log(JSON.stringify(await created.json()));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
JS

for authority in ns1.desec.io ns2.desec.org; do
  published=false
  for attempt in {1..60}; do
    answer=$(dig @"$authority" "$QUALIFICATION_HOST" A +norecurse +noall +comments +answer)
    if grep -q 'status: NOERROR' <<< "$answer" &&
       grep -Eq 'flags:.* aa[; ]' <<< "$answer" &&
       awk -v ip="$QUALIFICATION_IPV4" '$4 == "A" && $5 == ip {found=1} END {exit !found}' <<< "$answer"; then
      printf '%s\n%s\n' "$authority" "$answer"; published=true; break
    fi
    sleep 5
  done
  test "$published" = true
done
dig @1.1.1.1 "$QUALIFICATION_HOST" A +noall +comments +answer
dig @8.8.8.8 "$QUALIFICATION_HOST" A +noall +comments +answer
```

Require both public recursive answers to contain the intended address; negative caching can delay them. If propagation is pending, retain the VM and record the pending state rather than treating an API response as DNS success. Continue with the common qualification using `QUALIFICATION_HOST`; do not expose DNS credentials to common installation or qualification.

### Remove the temporary endpoint before releasing the address

After common fixture cleanup, use the same `DNS_SUBNAME`, `QUALIFICATION_HOST` and `QUALIFICATION_IPV4`. Supply the DNS token only in this provider cleanup shell. Refuse removal if the live RRset no longer matches this run:

On resumption after an uncertain DELETE, an authenticated GET returning HTTP 404 establishes that the RRset is already absent in the API. Skip the mutation and execute the authoritative absence loop below directly. Authentication, network and other HTTP errors do not establish absence and must be resolved first.

```bash
node <<'JS'
(async () => {
  const {DESEC_FKE_SYSTEMS_ROOT: token, DNS_SUBNAME: subname, QUALIFICATION_IPV4: address} = process.env;
  if (!token || !subname || !address) throw new Error('Missing DNS inputs');
  const url = `https://desec.io/api/v1/domains/acme.fke.systems/rrsets/${encodeURIComponent(subname)}/A/`;
  const headers = {Authorization: `Token ${token}`};
  const response = await fetch(url, {headers, signal: AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(`Inspect HTTP ${response.status}; reconcile before removal`);
  const rrset = await response.json();
  if (rrset.records.length !== 1 || rrset.records[0] !== address) throw new Error('DNS ownership mismatch');
  const removed = await fetch(url, {method: 'DELETE', headers, signal: AbortSignal.timeout(15000)});
  if (removed.status !== 204) throw new Error(`Delete HTTP ${removed.status}; reread before retry`);
  console.log('Owned A RRset removed from API');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
JS

for authority in ns1.desec.io ns2.desec.org; do
  absent=false
  for attempt in {1..120}; do
    answer=$(dig @"$authority" "$QUALIFICATION_HOST" A +norecurse +noall +comments +answer)
    if grep -Eq 'status: (NOERROR|NXDOMAIN)' <<< "$answer" &&
       grep -Eq 'flags:.* aa[; ]' <<< "$answer" &&
       ! awk '$4 == "A" || $4 == "CNAME" {found=1} END {exit !found}' <<< "$answer"; then
      printf '%s\n%s\n' "$authority" "$answer"; absent=true; break
    fi
    sleep 5
  done
  test "$absent" = true
done
```

Both authoritative responses must prove absence before releasing the VM's IPs through the selected provider's removal procedure. A timeout, SERVFAIL, empty failed query or API 204 is not that proof. If convergence exceeds the bounded wait, keep the address allocated, investigate and repeat observation. Recursive caches may retain the prior address for its TTL; do not reuse this endpoint during that interval.
