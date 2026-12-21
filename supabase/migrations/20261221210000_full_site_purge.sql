-- Full site data purge is callable only by the service-role Edge Function.
-- Application schema and Supabase migration metadata are retained.
create or replace function public.purge_all_site_data()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, private, realtime, cron, pg_temp
as $function$
declare
  v_table record;
  v_job record;
  v_public_count integer := 0;
  v_private_count integer := 0;
  v_user_count integer := 0;
begin
  select count(*) into v_user_count from auth.users;

  -- Clear application-owned private tables (currently username reservations).
  for v_table in
    select tablename
    from pg_catalog.pg_tables
    where schemaname = 'private'
  loop
    execute format('truncate table private.%I restart identity cascade', v_table.tablename);
    v_private_count := v_private_count + 1;
  end loop;

  -- Clear every application table in public, retaining app_settings only long
  -- enough to write the final site_locked flag after Auth accounts are removed.
  for v_table in
    select tablename
    from pg_catalog.pg_tables
    where schemaname = 'public'
      and tablename not in ('app_settings', 'spatial_ref_sys')
  loop
    execute format('truncate table public.%I restart identity cascade', v_table.tablename);
    v_public_count := v_public_count + 1;
  end loop;

  -- Remove app configuration and references to Auth users before deleting Auth.
  delete from public.app_settings;
  delete from auth.audit_log_entries;
  delete from realtime.messages;

  -- Remove the site's scheduled publish job and its run history, if present.
  for v_job in
    select jobid
    from cron.job
    where jobname like 'konkorinu-%'
  loop
    delete from cron.job_run_details where jobid = v_job.jobid;
    perform cron.unschedule(v_job.jobid);
  end loop;

  -- Profiles and other public references are already empty, so this also
  -- removes the administrator and every participant login account.
  delete from auth.users;

  -- Keep only the public lock marker; all app settings and account references
  -- have been erased. The database transaction commits this lock atomically.
  insert into public.app_settings(key, value)
  values ('site_locked', 'true')
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object(
    'success', true,
    'truncated_public_tables', v_public_count,
    'truncated_private_tables', v_private_count,
    'deleted_auth_users', v_user_count,
    'site_locked', true
  );
end;
$function$;

revoke all on function public.purge_all_site_data() from public, anon, authenticated;
grant execute on function public.purge_all_site_data() to service_role;
