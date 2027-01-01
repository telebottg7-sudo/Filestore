-- Support creator-scoped catalog pages, reference checks and recent analytics.
CREATE INDEX IF NOT EXISTS share_links_creator_created_idx ON share_links(created_by, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS paid_file_links_creator_created_idx ON paid_file_links(created_by, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS paid_batch_links_creator_created_idx ON paid_batch_links(created_by, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS share_link_items_file_idx ON share_link_items(file_id);
CREATE INDEX IF NOT EXISTS paid_batch_items_file_idx ON paid_batch_items(file_id);
CREATE INDEX IF NOT EXISTS link_open_events_opened_at_idx ON link_open_events(opened_at DESC);
