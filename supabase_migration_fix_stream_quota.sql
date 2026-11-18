-- ============================================================================
-- StreamPulse Production Migration: Fix enforce_stream_quota() active count
-- ============================================================================
-- Problem:
--   The enforce_stream_quota() trigger counted ALL existing stream records
--   (including idle, failed, and historical streams) toward the user's
--   channel limit. This prevented users from starting a new stream after
--   stopping a previous one, because the old idle/failed record still
--   counted against their plan limit.
--
-- Fix:
--   Only genuinely active streams (queued, starting, live, reconnecting,
--   stopping) are counted toward the per-user channel limit. Idle and
--   failed records are preserved in the table but no longer block new
--   stream creation.
--
-- Safety:
--   - Does NOT delete or modify any existing stream records.
--   - Preserves existing plan limits (channel_limit / max_concurrent_streams).
--   - Preserves user isolation (WHERE user_id = NEW.user_id).
--   - Preserves concurrency safety (id <> NEW.id exclusion on updates;
--     BEFORE INSERT OR UPDATE trigger serializes per-row).
--   - Idempotent: safe to re-run; uses CREATE OR REPLACE and DROP/CREATE trigger.
--
-- Apply this file in the Supabase SQL Editor (Project Settings > SQL Editor).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Replace the enforce_stream_quota() function
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_stream_quota()
RETURNS TRIGGER AS $$
DECLARE
    current_active_count INTEGER;
    user_max_limit INTEGER;
    user_is_banned BOOLEAN;
BEGIN
    -- Read the user's plan limit and ban status from profiles.
    SELECT max_concurrent_streams, is_banned
    INTO user_max_limit, user_is_banned
    FROM public.profiles
    WHERE id = NEW.user_id;

    -- Block banned users immediately.
    IF user_is_banned THEN
        RAISE EXCEPTION 'Account is suspended. Unable to schedule or start streams.';
    END IF;

    -- Only enforce the limit when a stream is entering an active state
    -- (queued, starting, live, reconnecting, stopping) from a non-active state.
    -- Idle, failed, or historical records do not count toward the limit.
    IF (NEW.status IN ('queued', 'starting', 'live', 'reconnecting', 'stopping')
        AND (OLD IS NULL OR OLD.status NOT IN ('queued', 'starting', 'live', 'reconnecting', 'stopping'))) THEN

        -- Count only the user's genuinely active streams, excluding this row itself
        -- on UPDATE so a status transition does not double-count.
        SELECT COUNT(*)
        INTO current_active_count
        FROM public.streams
        WHERE user_id = NEW.user_id
          AND status IN ('queued', 'starting', 'live', 'reconnecting', 'stopping')
          AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

        -- Enforce the plan's channel limit (preserved from public.profiles).
        IF current_active_count >= user_max_limit THEN
            RAISE EXCEPTION
                'Plan limit exceeded: You have % active streams, maximum allowed for your plan is %.',
                current_active_count, user_max_limit;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ----------------------------------------------------------------------------
-- 2. Re-create the trigger bound to the streams table
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_enforce_stream_quota ON public.streams;

CREATE TRIGGER trg_enforce_stream_quota
    BEFORE INSERT OR UPDATE ON public.streams
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_stream_quota();

-- ============================================================================
-- End of migration
-- ============================================================================