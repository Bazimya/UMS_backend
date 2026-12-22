-- Rollback of 010_community_records.sql
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_visitors', 'SELECT count(*) FROM ums_community_activities', 'SELECT count(*) FROM ums_infrastructure', 'SELECT count(*) FROM ums_posts'] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DELETE FROM ums_authz_role_permissions WHERE perm_code IN ('visitor.read','community.read','activity.read','activity.manage','infrastructure.read','infrastructure.manage','announcement.manage','post.read','post.create');
DELETE FROM ums_authz_permissions WHERE perm_code IN ('visitor.read','community.read','activity.read','activity.manage','infrastructure.read','infrastructure.manage','announcement.manage','post.read','post.create');
DROP TABLE ums_post_replies, ums_posts, ums_infrastructure, ums_infrastructure_categories, ums_community_activities, ums_visitors;
