begin;

create table if not exists public.visitor_observations (
    id bigint generated always as identity primary key,
    place_id text not null,
    people_range text not null,
    observed_at double precision not null
);

create index if not exists observations_place_time
    on public.visitor_observations (place_id, observed_at);

create table if not exists public.visit_plans (
    visitor_id text not null,
    visit_date text not null,
    place_id text not null,
    slot text not null,
    university text not null default 'mai',
    primary key (visitor_id, visit_date)
);

alter table public.visitor_observations enable row level security;
alter table public.visit_plans enable row level security;

commit;
