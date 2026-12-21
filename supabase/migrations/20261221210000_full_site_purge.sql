-- Full site data purge is callable only by the service-role Edge Function.
-- The app schema is retained; every public application table is emptied.
create or replace function public.purge_all_site_data()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_table record;
  v_table_count integer := 0;
  v_user_count integer := 0;
begin
  select count(*) into v_user_count from auth.users;

  -- Truncate every application table in public, retaining only the lock table
  -- until it is recreated with the final locked state below.
  for v_table in
    select tablename
    from pg_catalog.pg_tables
    where schemaname = 'public'
      and tablename not in ('app_settings', 'spatial_ref_sys')
  loop
    execute format('truncate table public.%I restart identity cascade', v_table.tablename);
    v_table_count := v_table_count + 1;
  end loop;

  -- Removing profiles first means the existing administrator-protection
  -- trigger on auth.users no longer sees any admin profile to protect.
  delete from auth.users;

  delete from public.app_settings;
  insert into public.app_settings(key, value)
  values ('site_locked', 'true')
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object(
    'success', true,
    'truncated_public_tables', v_table_count,
    'deleted_auth_users', v_user_count,
    'site_locked', true
  );
end;
$function$;

revoke all on function public.purge_all_site_data() from public, anon, authenticated;
grant execute on function public.purge_all_site_data() to service_role;
