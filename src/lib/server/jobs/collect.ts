// Hourly source collection. Each source fails independently. Collecting never publishes anything
// itself: leads wait for an editor or, when AI_AUTO_PUBLISH is on, for the AI review.
import type { CollectorSourceId } from '#lib/config/index.ts';
import { fetchKnownExploited } from '../clients/cisa-kev.ts';
import { fetchGithubAdvisories } from '../clients/github-advisories.ts';
import type { CandidateLead } from '../clients/leads.ts';
import { fetchFeed, type Feed } from '../clients/rss.ts';
import { leadCutoff, type Context } from '../context.ts';
import { recordCollection, recordCollectionFailure } from '../db/candidates.ts';

type Collector = (ctx: Context) => Promise<CandidateLead[]>;

const feedOptions = ({ config: { collection } }: Context) =>
  ({ maxBytes: collection.maxFeedBytes, timeoutMs: collection.timeoutMs, maxDetail: collection.maxDetail });
const rss = (feed: Feed): Collector => (ctx) => fetchFeed(ctx.http, feed, feedOptions(ctx));

/** Add a source here and to `collectorSourceIds` in #lib/config/defaults.ts. Every origin is fixed. */
export const collectors: Record<CollectorSourceId, Collector> = {
  cisa: (ctx) => fetchKnownExploited(ctx.http, feedOptions(ctx)),
  ghsa: (ctx) => fetchGithubAdvisories(ctx.http, { ...feedOptions(ctx), token: ctx.env.GITHUB_API_TOKEN }),
  cisa_advisories: rss({
    url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml', hosts: ['www.cisa.gov'],
    path: /^\/news-events\/[\w/-]+$/, category: 'vulnerability'
  }),
  hackernews: rss({
    url: 'https://feeds.feedburner.com/TheHackersNews', hosts: ['thehackernews.com'],
    path: /^\/\d{4}\/\d{2}\/[\w-]+\.html$/, category: 'attack'
  }),
  krebs: rss({
    url: 'https://krebsonsecurity.com/feed/', hosts: ['krebsonsecurity.com'],
    path: /^\/\d{4}\/\d{2}\/[\w-]+\/?$/, category: 'attack'
  }),
  helpnetsecurity: rss({
    url: 'https://www.helpnetsecurity.com/feed/', hosts: ['www.helpnetsecurity.com'],
    path: /^\/\d{4}\/\d{2}\/\d{2}\/[\w-]+\/?$/, category: 'attack'
  }),
  therecord: rss({
    url: 'https://therecord.media/feed', hosts: ['therecord.media'], path: /^\/[\w-]+\/?$/, category: 'attack'
  }),
  // Refuses requests from Cloudflare's network (HTTP 403), so it is left out of COLLECTOR_SOURCES in wrangler.jsonc.
  bleepingcomputer: rss({
    url: 'https://www.bleepingcomputer.com/feed/', hosts: ['www.bleepingcomputer.com'],
    path: /^\/news\/security\/[\w-]+\/?$/, category: 'attack'
  })
};

export type CollectionResult = { provider: CollectorSourceId; count: number } | { provider: CollectorSourceId; error: string };

/** Keep the newest version of each lead, newest first, capped per source. */
function latest(leads: CandidateLead[], limit: number): CandidateLead[] {
  const byId = new Map<string, CandidateLead>();
  for (const lead of leads) {
    if (lead.updated >= (byId.get(lead.id)?.updated ?? '')) byId.set(lead.id, lead);
  }
  return [...byId.values()].sort((a, b) => b.occurred.localeCompare(a.occurred)).slice(0, limit);
}

export async function runCollection(ctx: Context): Promise<CollectionResult[]> {
  const { db, config, clock, metrics } = ctx;
  const cutoff = leadCutoff(ctx);
  return Promise.all(config.collection.sources.map(async (provider): Promise<CollectionResult> => {
    try {
      const recent = (await collectors[provider](ctx)).filter((lead) => lead.occurred >= cutoff);
      const leads = latest(recent, config.collection.maxCandidatesPerSource);
      await recordCollection(db, provider, leads, clock.timestamp);
      metrics.write('collection', { label: provider, status: 'ok', values: [leads.length] });
      return { provider, count: leads.length };
    } catch (failure) {
      const message = failure instanceof SyntaxError ? 'Invalid feed JSON' : String((failure as Error)?.message).slice(0, 160);
      await recordCollectionFailure(db, provider, clock.timestamp, message);
      metrics.write('collection', { label: provider, status: 'error' });
      return { provider, error: message };
    }
  }));
}
