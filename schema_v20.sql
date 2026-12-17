-- schema_v20: close the last team-wide edit/delete gaps found in the Dec 2026 security check.
-- Safe to run more than once. Skips tables that don't exist.

do $$
declare p record; t text;
begin
  -- Remove the old "any team member can update/delete" rules on these tables.
  foreach t in array array['activities','goals','market_comps','listing_interests','pool_games','buyer_profiles'] loop
    if to_regclass('public.'||t) is null then continue; end if;
    for p in select policyname from pg_policies where schemaname='public' and tablename=t and cmd in ('UPDATE','DELETE') loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
  end loop;

  -- Activity log: append-only, so the history can't be quietly edited or erased.
  -- (Nothing is added back for activities, pool_games or buyer_profiles.)

  if to_regclass('public.goals') is not null then
    execute $p$create policy "owner edits goals" on goals for update using (public.can_edit(owner_email, '{}')) with check (public.is_team())$p$;
    execute $p$create policy "owner deletes goals" on goals for delete using (public.can_edit(owner_email, '{}'))$p$;
  end if;
  if to_regclass('public.market_comps') is not null then
    execute $p$create policy "owner edits comps" on market_comps for update using (public.can_edit(owner_email, '{}')) with check (public.is_team())$p$;
    execute $p$create policy "owner deletes comps" on market_comps for delete using (public.can_edit(owner_email, '{}'))$p$;
  end if;
  if to_regclass('public.listing_interests') is not null then
    execute $p$create policy "listing editors manage interests" on listing_interests for update
      using (exists (select 1 from listings l where l.id = listing_id and public.can_edit(l.owner_email, l.broker_emails)))$p$;
    execute $p$create policy "listing editors remove interests" on listing_interests for delete
      using (exists (select 1 from listings l where l.id = listing_id and public.can_edit(l.owner_email, l.broker_emails)))$p$;
  end if;
end $$;

select 'security tightened' as result;
