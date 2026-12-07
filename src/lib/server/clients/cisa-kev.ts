// CISA Known Exploited Vulnerabilities catalog.
import { isRecord, toIsoTimestamp } from '#lib/util/validate.ts';
import { expectJson, type HttpClient } from './http.ts';
import { plain, type CandidateLead } from './leads.ts';

export const kevOrigin = 'https://www.cisa.gov';
const feedPath = '/sites/default/files/feeds/known_exploited_vulnerabilities.json';

function normalize(row: unknown, maxDetail: number): CandidateLead | null {
  if (!isRecord(row)) return null;
  const id = row.cveID;
  const added = toIsoTimestamp(row.dateAdded);
  const name = plain(row.vulnerabilityName, 200);
  if (typeof id !== 'string' || !/^CVE-\d{4}-\d{4,}$/.test(id) || !added || !name) return null;
  const action = plain(row.requiredAction, maxDetail);
  const detail = [
    'Listed in the CISA Known Exploited Vulnerabilities catalog: exploitation has been observed.',
    plain(row.shortDescription, maxDetail), action && `Required action: ${action}`,
    row.knownRansomwareCampaignUse === 'Known' && 'Known to be used in ransomware campaigns.'
  ].filter(Boolean).join(' ').slice(0, maxDetail);
  return {
    id, title: `${id}: ${name}`.slice(0, 250), url: `https://www.cve.org/CVERecord?id=${id}`,
    impact: 'none', status: 'cataloged', occurred: added, updated: added, category: 'vulnerability', detail, cvss: null
  };
}

export async function fetchKnownExploited(http: HttpClient, options: { maxBytes: number; timeoutMs: number; maxDetail: number }): Promise<CandidateLead[]> {
  const response = await http.request(`${kevOrigin}${feedPath}`, {
    headers: { Accept: 'application/json' }, timeoutMs: options.timeoutMs
  });
  const data = await expectJson(response, options.maxBytes);
  const rows = isRecord(data) ? data.vulnerabilities : null;
  if (!Array.isArray(rows)) throw new Error('Invalid source feed');
  return rows.flatMap((row) => normalize(row, options.maxDetail) ?? []);
}
