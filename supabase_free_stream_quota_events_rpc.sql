-- Atomic rolling-window Free quota accounting for public.free_stream_usage_events.
-- Apply after creating the events table and its user/time index.
CREATE OR REPLACE FUNCTION public.record_free_stream_usage_event(
  p_user_id UUID,
  p_stream_id UUID,
  p_seconds INTEGER,
  p_window_start TIMESTAMPTZ,
  p_max_seconds INTEGER DEFAULT 3600
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_used BIGINT;
  v_add INTEGER;
  v_paid_tier TEXT;
  v_tier TEXT;
  v_status TEXT;
  v_expiry TIMESTAMPTZ;
BEGIN
  IF p_seconds IS NULL OR p_seconds < 0 OR p_max_seconds IS NULL OR p_max_seconds <= 0 THEN
    RAISE EXCEPTION 'Invalid Free streaming usage increment';
  END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Free streaming profile not found'; END IF;

  v_paid_tier := lower(COALESCE(v_profile.paid_plan_tier, ''));
  v_status := lower(COALESCE(v_profile.subscription_status, v_profile.status, ''));
  v_tier := lower(COALESCE(v_profile.subscription_tier, v_profile.plan_tier, 'free'));
  IF v_paid_tier IN ('weekly','basic','pro','business')
     AND (v_profile.paid_plan_expires_at > now() OR v_profile.expires_at > now() OR v_profile.current_period_end > now()) THEN
    RETURN jsonb_build_object('paid', TRUE, 'tracked', FALSE, 'exhausted', FALSE);
  END IF;
  v_expiry := COALESCE(v_profile.current_period_end, v_profile.expires_at, v_profile.paid_plan_expires_at);
  IF v_tier IN ('weekly','basic','pro','business') AND v_status IN ('active','paid','expired')
     AND (v_profile.paid_plan_expires_at > now() OR v_profile.expires_at > now() OR v_profile.current_period_end > now()
          OR (v_profile.paid_plan_expires_at IS NULL AND v_profile.expires_at IS NULL AND v_profile.current_period_end IS NULL)) THEN
    RETURN jsonb_build_object('paid', TRUE, 'tracked', FALSE, 'exhausted', FALSE);
  END IF;

  SELECT COALESCE(SUM(seconds_used), 0) INTO v_used
    FROM public.free_stream_usage_events
    WHERE user_id = p_user_id AND recorded_at >= p_window_start;
  IF v_used >= p_max_seconds THEN
    RETURN jsonb_build_object('tracked', TRUE, 'used_seconds', v_used,
      'remaining_seconds', 0, 'exhausted', TRUE);
  END IF;
  v_add := LEAST(p_seconds, p_max_seconds - v_used);
  IF v_add > 0 THEN
    INSERT INTO public.free_stream_usage_events(user_id, stream_id, seconds_used)
      VALUES (p_user_id, p_stream_id, v_add);
  END IF;
  v_used := v_used + v_add;
  RETURN jsonb_build_object('tracked', TRUE, 'used_seconds', v_used,
    'remaining_seconds', GREATEST(0, p_max_seconds - v_used), 'added_seconds', v_add,
    'exhausted', v_used >= p_max_seconds);
END;
$$;

REVOKE ALL ON FUNCTION public.record_free_stream_usage_event(UUID, UUID, INTEGER, TIMESTAMPTZ, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_free_stream_usage_event(UUID, UUID, INTEGER, TIMESTAMPTZ, INTEGER)
  TO service_role;