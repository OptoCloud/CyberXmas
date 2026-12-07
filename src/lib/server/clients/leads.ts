import type { Category } from '#lib/domain/incidents.ts';

/** A normalized lead from any collector, before it is stored as an editorial candidate. */
export interface CandidateLead {
  id: string;
  title: string;
  /** The original source: the article, advisory or CVE record itself. */
  url: string;
  impact: string;
  status: string;
  occurred: string;
  updated: string;
  category: Category;
  /** What the source itself says about the lead, as plain text. The AI editor writes only from this. */
  detail: string;
  /** CVSS base score when the source publishes one. */
  cvss: number | null;
}

/** Collapse whitespace and cap the length of source text. */
export const plain = (text: unknown, limit: number): string =>
  typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, limit) : '';

export const isScore = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 10;
