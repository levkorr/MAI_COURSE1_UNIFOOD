begin;

alter table public.visit_plans add column if not exists created_at double precision;
alter table public.visitor_observations
    add column if not exists visitor_id text,
    add column if not exists first_at double precision,
    add column if not exists planned_at double precision;

create unique index if not exists observation_per_visitor
    on public.visitor_observations (place_id, visitor_id);

commit;
