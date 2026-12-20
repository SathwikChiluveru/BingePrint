-- Keep the shared rate-limit table inaccessible to anonymous PostgREST callers.
-- Signed-in callers can only consume a bounded number of their own buckets per day.

create index if not exists rate_limit_buckets_account_window_idx
  on public.rate_limit_buckets ((split_part(bucket_key, ':', 1)), window_start);

create or replace function public.rate_limit_hit(p_key text, p_limit integer, p_window_seconds integer)
returns boolean
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  uid         uuid := auth.uid();
  win_seconds integer := least(greatest(coalesce(p_window_seconds, 60), 60), 86400);
  max_count   integer := least(greatest(coalesce(p_limit, 1), 1), 100000);
  k           text;
  win         timestamptz;
  n           integer;
begin
  if uid is null then
    return false;
  end if;

  if p_key is null or p_key !~ '^[a-f0-9]{64}$' then
    return false;
  end if;

  -- Scope all rows to the authenticated user and cap each account to 25 distinct
  -- bucket names and 10,000 rows per day. The application uses only a handful of
  -- stable user buckets.
  k := uid::text || ':' || p_key;
  win := to_timestamp(floor(extract(epoch from now()) / win_seconds) * win_seconds);

  delete from public.rate_limit_buckets b
   where b.window_start < now() - interval '1 day';

  -- Serialize the quota check and insert for the same account.
  perform pg_advisory_xact_lock(hashtextextended('rate-limit:' || uid::text, 0));

  if ((select count(*)
        from public.rate_limit_buckets b
       where split_part(b.bucket_key, ':', 1) = uid::text
         and b.window_start >= now() - interval '1 day') >= 10000
      or (select count(distinct split_part(b.bucket_key, ':', 2))
           from public.rate_limit_buckets b
          where split_part(b.bucket_key, ':', 1) = uid::text
            and b.window_start >= now() - interval '1 day') >= 25)
     and not exists (
       select 1 from public.rate_limit_buckets b
        where b.bucket_key = k and b.window_start = win
     ) then
    return false;
  end if;

  insert into public.rate_limit_buckets as b (bucket_key, window_start, count)
  values (k, win, 1)
  on conflict (bucket_key, window_start) do update set count = b.count + 1
  returning b.count into n;

  return n <= max_count;
end;
$$;

revoke all on function public.rate_limit_hit(text, integer, integer) from public, anon;
grant execute on function public.rate_limit_hit(text, integer, integer) to authenticated;
