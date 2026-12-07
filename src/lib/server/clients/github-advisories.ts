// GitHub Advisory Database: reviewed advisories rated critical (public REST API). A token is optional,
// but GitHub refuses most anonymous requests from Cloudflare's shared addresses.
// Only the advisory's one-line summary and package names are kept. Its long description can hold
// reproduction detail, which the site never republishes.
import { isRecord, toIsoTimestamp } from '#lib/util/validate.ts';
import { expectJson, type HttpClient } from './http.ts';
import { isScore, plain, type CandidateLead } from './leads.ts';

const endpoint = 'https://api.github.com/advisories?type=reviewed&severity=critical&sort=published&per_page=100';

function score(row: Record<string, unknown>): number | null {
  const severities = isRecord(row.cvss_severities) ? row.cvss_severities : {};
  for (const cvss of [severities.cvss_v4, severities.cvss_v3, row.cvss]) {
    if (isRecord(cvss) && isScore(cvss.score) && cvss.score > 0) return cvss.score;
  }
  return null;
}

function normalize(row: unknown, maxDetail: number): CandidateLead | null {
  if (!isRecord(row)) return null;
  const id = typeof row.ghsa_id === 'string' && /^GHSA(-[a-z0-9]{4}){3}$/i.test(row.ghsa_id) ? row.ghsa_id : '';
  const summary = plain(row.summary, 220);
  const occurred = toIsoTimestamp(row.published_at);
  const updated = toIsoTimestamp(row.updated_at) || occurred;
  if (!id || !summary || !occurred || row.withdrawn_at) return null;
  const cve = typeof row.cve_id === 'string' && /^CVE-\d{4}-\d{4,}$/.test(row.cve_id) ? row.cve_id : '';
  const packages = (Array.isArray(row.vulnerabilities) ? row.vulnerabilities : []).flatMap((entry) => {
    const pack = isRecord(entry) && isRecord(entry.package) ? entry.package : {};
    const name = plain(pack.name, 100);
    return name ? [`${plain(pack.ecosystem, 30)} ${name}`.trim()] : [];
  });
  const detail = [
    `GitHub-reviewed advisory ${id}${cve ? ` (${cve})` : ''}, rated critical.`, `${summary}.`,
    packages.length ? `Affected packages: ${[...new Set(packages)].slice(0, 8).join(', ')}.` : ''
  ].filter(Boolean).join(' ').slice(0, maxDetail);
  return {
    id, title: `${cve || id}: ${summary}`.slice(0, 250), url: `https://github.com/advisories/${id}`,
    impact: 'critical', status: 'reviewed', occurred, updated, category: 'vulnerability', detail, cvss: score(row)
  };
}

export async function fetchGithubAdvisories(http: HttpClient, options: {
  maxBytes: number; timeoutMs: number; maxDetail: number; token?: string;
}): Promise<CandidateLead[]> {
  const response = await http.request(endpoint, {
    headers: {
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
    },
    timeoutMs: options.timeoutMs
  });
  const rows = await expectJson(response, options.maxBytes);
  if (!Array.isArray(rows)) throw new Error('Invalid source feed');
  return rows.flatMap((row) => normalize(row, options.maxDetail) ?? []);
}
