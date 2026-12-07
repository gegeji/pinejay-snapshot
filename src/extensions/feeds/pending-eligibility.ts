export const PENDING_ELIGIBLE_PREDICATE = `
  CASE
    WHEN feed_sources.kind IN ('x_home', 'x_user', 'x_list') THEN (
      posted_at IS NULL
      OR datetime(posted_at) IS NULL
      OR datetime(posted_at) >= datetime(@cutoff)
    )
    ELSE (
      posted_at IS NULL
      OR datetime(posted_at) IS NULL
      OR datetime(posted_at) >= datetime(@cutoff)
      OR datetime(fetched_at) >= datetime(@cutoff)
    )
  END
`;
