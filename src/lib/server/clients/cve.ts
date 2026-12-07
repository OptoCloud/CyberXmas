// CVE Program record lookups (CVE Services API).
import { isRecord } from '#lib/util/validate.ts';
import { expectJson, type HttpClient } from './http.ts';
import { isScore } from './leads.ts';

export type CveRecordState = 'published' | 'missing' | 'unavailable';

type CveRecord = { state: CveRecordState; record?: Record<string, unknown> };

async function getCveRecord(http: HttpClient, id: string): Promise<CveRecord> {
  const response = await http.request(`https://cveawg.mitre.org/api/cve/${encodeURIComponent(id)}`);
  if (response.status === 404) return { state: 'missing' };
  if (!response.ok) return { state: 'unavailable' };
  const record = await expectJson(response, 2 * 1024 * 1024);
  const metadata = isRecord(record) && isRecord(record.cveMetadata) ? record.cveMetadata : null;
  return metadata?.cveId === id && metadata.state === 'PUBLISHED'
    ? { state: 'published', record: record as Record<string, unknown> } : { state: 'missing' };
}

export const getCveRecordState = async (http: HttpClient, id: string): Promise<CveRecordState> => (await getCveRecord(http, id)).state;

const versions = ['cvssV4_0', 'cvssV3_1', 'cvssV3_0'];

/** The CVSS base score in a published CVE record: the assigner's own first, then an enriching body's (CISA ADP). Null when none. */
export async function getCveScore(http: HttpClient, id: string): Promise<number | null> {
  const { record } = await getCveRecord(http, id);
  const containers = isRecord(record?.containers) ? record.containers : {};
  for (const container of [containers.cna, ...(Array.isArray(containers.adp) ? containers.adp : [])]) {
    const metrics = isRecord(container) && Array.isArray(container.metrics) ? container.metrics : [];
    for (const version of versions) {
      for (const metric of metrics) {
        const cvss = isRecord(metric) ? metric[version] : null;
        if (isRecord(cvss) && isScore(cvss.baseScore)) return cvss.baseScore;
      }
    }
  }
  return null;
}
