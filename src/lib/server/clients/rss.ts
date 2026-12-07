// RSS 2.0 feeds from a fixed list of security publishers. Only each item's headline, link, date and
// teaser are read; the article itself is never fetched. Links must stay on the publisher's own site.
import type { Category } from '#lib/domain/incidents.ts';
import { parseHttpsUrl, toIsoTimestamp } from '#lib/util/validate.ts';
import { expectText, type HttpClient } from './http.ts';
import { plain, type CandidateLead } from './leads.ts';

export interface Feed {
  url: string;
  /** Hostnames an item may link to. */
  hosts: readonly string[];
  /** Paths that are stories, not index, sponsor or download pages. */
  path: RegExp;
  /** Category a lead starts with; the AI editor may reclassify a news story. */
  category: Category;
}

const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|quot|apos|nbsp|amp));/gi, (entity, decimal, hex, name) => {
    if (name) return named[name.toLowerCase()]!;
    const code = decimal ? Number(decimal) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** The text of the first `<name>` element in `item`, with markup and entities removed. */
function field(item: string, name: string, limit: number): string {
  const raw = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(item)?.[1] ?? '';
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  // Escaped HTML is decoded once to get the markup, CDATA already is markup; then tags go.
  const html = cdata ? cdata[1]! : decode(raw);
  return plain(decode(html.replace(/<[^>]*>/g, ' ')), limit);
}

export function parseFeed(xml: string, feed: Feed, maxDetail: number): CandidateLead[] {
  return xml.split(/<item[\s>]/).slice(1).flatMap((item): CandidateLead[] => {
    const title = field(item, 'title', 250);
    const link = parseHttpsUrl(field(item, 'link', 2048), { allowPort: false });
    const occurred = toIsoTimestamp(field(item, 'pubDate', 64));
    const detail = field(item, 'description', maxDetail);
    if (!title || !link || !occurred || !detail || !feed.hosts.includes(link.hostname) || !feed.path.test(link.pathname)) return [];
    return [{
      id: link.pathname.slice(0, 200), title, url: `https://${link.hostname}${link.pathname}`, impact: 'none',
      status: 'published', occurred, updated: occurred, category: feed.category, detail, cvss: null
    }];
  });
}

export async function fetchFeed(http: HttpClient, feed: Feed, options: { maxBytes: number; timeoutMs: number; maxDetail: number }): Promise<CandidateLead[]> {
  const response = await http.request(feed.url, {
    headers: { Accept: 'application/rss+xml, application/xml, text/xml' }, timeoutMs: options.timeoutMs
  });
  const xml = await expectText(response, options.maxBytes);
  if (!/<rss[\s>]/.test(xml)) throw new Error('Invalid source feed');
  return parseFeed(xml, feed, options.maxDetail);
}
