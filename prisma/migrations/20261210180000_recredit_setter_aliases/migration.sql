-- Re-credit bookings that a short "Booked by" answer attached to the wrong setter.
--
-- Run this file by hand against the Sales database. Do not run it from the
-- Vercel build, and do not use `prisma migrate deploy` or `prisma db push`
-- from CI. Production was built with `prisma db push`; `_prisma_migrations`
-- is not a baseline for this repo. Re-running is a no-op.
--
-- Booking does not store the raw "Booked by" text, only setterId. This file
-- can therefore move:
--   * booking cmxhr7zcf0017js084re9qv4u (Theresa Robledo) off the junk setter
--     "Calendly" (cmso6vfp10009ib04sc774wwz) onto setter-cal-mcauliffe, and
--     only while it is still on that junk row (an operator reassignment wins)
--   * any booking whose current setter's NAME is itself a Cal McAuliffe or
--     Chris Card alias ("Cal", "Chris Carr", "CC", ...) onto the real setter
-- Those alias-named rows are the auto-created junk members. The typed text
-- was saved as TeamMember.name. Other bookings that merely sit on "Calendly"
-- are NOT moved: that row also absorbed unmatched text, and we cannot tell
-- those apart without the Calendly event.
--
-- Bookings credited to "Christian" (or anyone else) because "Chris" used to
-- substring-match them are not moved here. After deploy, GET
-- /api/admin/setter-audit re-fetches "Booked by" and lists them. Review that
-- dry-run before POSTing fixes; it can overwrite a manual setter correction.
--
-- The "Calendly" member is deactivated (isActive=false, excluded from the
-- leaderboard) even if other bookings remain on it. Review those with:
--   SELECT id, "prospectName", "bookedAt"
--   FROM "Booking"
--   WHERE "setterId" = 'cmso6vfp10009ib04sc774wwz';

DO $$
DECLARE
  cal_id text;
  card_id text;
  name_count int;
  rec record;
BEGIN
  SELECT id INTO cal_id
  FROM "TeamMember"
  WHERE id = 'setter-cal-mcauliffe'
    AND role = 'setter'
    AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'cal mcauliffe';

  IF cal_id IS NULL THEN
    SELECT count(*) INTO name_count
    FROM "TeamMember"
    WHERE role = 'setter'
      AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'cal mcauliffe';
    IF name_count = 1 THEN
      SELECT id INTO cal_id
      FROM "TeamMember"
      WHERE role = 'setter'
        AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'cal mcauliffe';
    END IF;
  END IF;

  -- Fail closed only when the known mis-credit is still sitting on the junk
  -- setter and there is no Cal McAuliffe row to move it to. An empty or
  -- already-corrected database does not raise.
  IF cal_id IS NULL AND EXISTS (
    SELECT 1 FROM "Booking"
    WHERE id = 'cmxhr7zcf0017js084re9qv4u'
      AND "setterId" = 'cmso6vfp10009ib04sc774wwz'
  ) THEN
    RAISE EXCEPTION 'booking cmxhr7zcf0017js084re9qv4u is still on the Calendly setter, but no Cal McAuliffe setter row was found';
  END IF;

  SELECT count(*) INTO name_count
  FROM "TeamMember"
  WHERE role = 'setter'
    AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'chris card'
    AND "isActive" = true
    AND "excludeFromLeaderboard" = false;
  IF name_count = 1 THEN
    SELECT id INTO card_id
    FROM "TeamMember"
    WHERE role = 'setter'
      AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'chris card'
      AND "isActive" = true
      AND "excludeFromLeaderboard" = false;
  ELSIF name_count = 0 THEN
    SELECT count(*) INTO name_count
    FROM "TeamMember"
    WHERE role = 'setter'
      AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'chris card';
    IF name_count = 1 THEN
      SELECT id INTO card_id
      FROM "TeamMember"
      WHERE role = 'setter'
        AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'chris card';
    END IF;
  END IF;

  IF cal_id IS NOT NULL THEN
    UPDATE "Booking"
    SET "setterId" = cal_id
    WHERE id = 'cmxhr7zcf0017js084re9qv4u'
      AND "setterId" = 'cmso6vfp10009ib04sc774wwz';
    IF FOUND THEN
      INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
      SELECT
        'recredit-cmxhr7zcf0017js084re9qv4u',
        'booking',
        'cmxhr7zcf0017js084re9qv4u',
        'setter_alias_recredit',
        '{"setterId":"cmso6vfp10009ib04sc774wwz","setterName":"Calendly"}',
        json_build_object(
          'setterId', cal_id,
          'setterName', 'Cal McAuliffe',
          'reason', 'Booked by Cal matched junk setter Calendly'
        )::text,
        'setter_alias_migration',
        NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM "AuditLog" WHERE id = 'recredit-cmxhr7zcf0017js084re9qv4u'
      );
    END IF;

    FOR rec IN
      SELECT b.id AS booking_id, b."setterId" AS old_id, m.name AS old_name
      FROM "Booking" b
      JOIN "TeamMember" m ON m.id = b."setterId"
      WHERE m.role = 'setter'
        AND m.id <> cal_id
        AND lower(regexp_replace(btrim(m.name), '\s+', ' ', 'g')) IN ('cal', 'cal m', 'cal mcauliffe')
    LOOP
      UPDATE "Booking"
      SET "setterId" = cal_id
      WHERE id = rec.booking_id
        AND "setterId" = rec.old_id;
      INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
      SELECT
        'recredit-' || rec.booking_id,
        'booking',
        rec.booking_id,
        'setter_alias_recredit',
        json_build_object('setterId', rec.old_id, 'setterName', rec.old_name)::text,
        json_build_object('setterId', cal_id, 'setterName', 'Cal McAuliffe')::text,
        'setter_alias_migration',
        NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM "AuditLog" WHERE id = 'recredit-' || rec.booking_id
      );
    END LOOP;

    FOR rec IN
      SELECT id, name
      FROM "TeamMember"
      WHERE role = 'setter'
        AND id <> cal_id
        AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) IN ('cal', 'cal m', 'cal mcauliffe')
        AND ("isActive" = true OR "excludeFromLeaderboard" = false)
    LOOP
      UPDATE "TeamMember"
      SET "isActive" = false,
          "excludeFromLeaderboard" = true,
          "updatedAt" = NOW()
      WHERE id = rec.id;
      INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
      SELECT
        'recredit-deactivate-' || rec.id,
        'team_member',
        rec.id,
        'setter_alias_recredit',
        json_build_object('name', rec.name, 'isActive', true)::text,
        json_build_object('name', rec.name, 'isActive', false, 'excludeFromLeaderboard', true)::text,
        'setter_alias_migration',
        NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM "AuditLog" WHERE id = 'recredit-deactivate-' || rec.id
      );
    END LOOP;
  END IF;

  IF card_id IS NOT NULL THEN
    FOR rec IN
      SELECT b.id AS booking_id, b."setterId" AS old_id, m.name AS old_name
      FROM "Booking" b
      JOIN "TeamMember" m ON m.id = b."setterId"
      WHERE m.role = 'setter'
        AND m.id <> card_id
        AND lower(regexp_replace(btrim(m.name), '\s+', ' ', 'g')) IN ('chris', 'chris c', 'chris carr', 'chris card', 'cc')
    LOOP
      UPDATE "Booking"
      SET "setterId" = card_id
      WHERE id = rec.booking_id
        AND "setterId" = rec.old_id;
      INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
      SELECT
        'recredit-' || rec.booking_id,
        'booking',
        rec.booking_id,
        'setter_alias_recredit',
        json_build_object('setterId', rec.old_id, 'setterName', rec.old_name)::text,
        json_build_object('setterId', card_id, 'setterName', 'Chris Card')::text,
        'setter_alias_migration',
        NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM "AuditLog" WHERE id = 'recredit-' || rec.booking_id
      );
    END LOOP;

    FOR rec IN
      SELECT id, name
      FROM "TeamMember"
      WHERE role = 'setter'
        AND id <> card_id
        AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) IN ('chris', 'chris c', 'chris carr', 'chris card', 'cc')
        AND ("isActive" = true OR "excludeFromLeaderboard" = false)
    LOOP
      UPDATE "TeamMember"
      SET "isActive" = false,
          "excludeFromLeaderboard" = true,
          "updatedAt" = NOW()
      WHERE id = rec.id;
      INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
      SELECT
        'recredit-deactivate-' || rec.id,
        'team_member',
        rec.id,
        'setter_alias_recredit',
        json_build_object('name', rec.name, 'isActive', true)::text,
        json_build_object('name', rec.name, 'isActive', false, 'excludeFromLeaderboard', true)::text,
        'setter_alias_migration',
        NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM "AuditLog" WHERE id = 'recredit-deactivate-' || rec.id
      );
    END LOOP;
  END IF;

  UPDATE "TeamMember"
  SET "isActive" = false,
      "excludeFromLeaderboard" = true,
      "updatedAt" = NOW()
  WHERE id = 'cmso6vfp10009ib04sc774wwz'
    AND role = 'setter'
    AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = 'calendly'
    AND ("isActive" = true OR "excludeFromLeaderboard" = false);
  IF FOUND THEN
    INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "oldValue", "newValue", "performedBy", "createdAt")
    SELECT
      'recredit-deactivate-cmso6vfp10009ib04sc774wwz',
      'team_member',
      'cmso6vfp10009ib04sc774wwz',
      'setter_alias_recredit',
      '{"name":"Calendly","isActive":true}',
      '{"name":"Calendly","isActive":false,"excludeFromLeaderboard":true}',
      'setter_alias_migration',
      NOW()
    WHERE NOT EXISTS (
      SELECT 1 FROM "AuditLog" WHERE id = 'recredit-deactivate-cmso6vfp10009ib04sc774wwz'
    );
  END IF;
END $$;
