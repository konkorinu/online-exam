-- Allow every visitor to read only the global site-lock flag.
-- All writes remain restricted by the existing administrator-only INSERT/UPDATE policies.
insert into public.app_settings (key, value)
values ('site_locked', 'false')
on conflict (key) do nothing;

grant select on public.app_settings to anon;

drop policy if exists "Public can read global site lock" on public.app_settings;
create policy "Public can read global site lock"
on public.app_settings
for select
to anon, authenticated
using (key = 'site_locked');
