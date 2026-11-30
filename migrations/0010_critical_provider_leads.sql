-- Provider status pages now feed the desk only when the provider rates an incident critical.
-- Clear the routine ones still waiting in the queue. Leads an editor already reviewed or
-- dismissed are kept, and CISA leads (category 'vulnerability') are untouched.
DELETE FROM editorial_candidates
WHERE review_status = 'pending' AND category = 'outage' AND impact <> 'critical';
