-- Phase 5: hybrid duplicate retrieval. PostgreSQL full-text search is always on; gte-small
-- embeddings (384 dimensions, computed in Edge Functions at no cost) add semantic similarity.
-- Search data lives in its own table so issue rows sent to browsers stay small.

create extension if not exists vector with schema extensions;

create table public.issue_search (
  issue_id uuid primary key references public.issues (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  search_tsv tsvector not null,
  embedding extensions.vector(384),
  embedding_model text check (char_length(embedding_model) <= 80),
  content_hash text not null,
  updated_at timestamptz not null default now()
);

create index issue_search_project_idx on public.issue_search (project_id);
create index issue_search_tsv_idx on public.issue_search using gin (search_tsv);
create index issue_search_embedding_idx on public.issue_search
  using hnsw (embedding extensions.vector_cosine_ops);

alter table public.issue_search enable row level security;
-- No grants and no policies: only Edge Functions read or write search data.

-- Keeps the text index current and clears a stale embedding when the issue text changes.
create or replace function public.sync_issue_search()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  hash text := md5(coalesce(new.title, '') || '|' || coalesce(new.description, '') || '|' || coalesce(new.product_area, ''));
begin
  insert into public.issue_search (issue_id, project_id, search_tsv, content_hash)
  values (
    new.id, new.project_id,
    setweight(to_tsvector('english', coalesce(new.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(new.product_area, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(new.description, '')), 'C'),
    hash
  )
  on conflict (issue_id) do update set
    search_tsv = excluded.search_tsv,
    content_hash = excluded.content_hash,
    embedding = case when public.issue_search.content_hash = excluded.content_hash then public.issue_search.embedding end,
    embedding_model = case when public.issue_search.content_hash = excluded.content_hash then public.issue_search.embedding_model end,
    updated_at = now();
  return new;
end;
$$;

create trigger issues_sync_search
  after insert or update of title, description, product_area on public.issues
  for each row execute function public.sync_issue_search();

-- Text rank and cosine similarity for a fixed set of eligible issues in one project.
-- Query words are OR-ed so a partial overlap still ranks.
create or replace function public.issue_search_scores(
  p_project_id uuid,
  p_issue_ids uuid[],
  p_query_text text,
  p_query_embedding extensions.vector(384) default null
)
returns table (issue_id uuid, text_rank real, semantic_similarity real)
language plpgsql
stable
set search_path = ''
as $$
declare
  lexemes text[] := tsvector_to_array(to_tsvector('english', coalesce(p_query_text, '')));
  query tsquery := case when cardinality(lexemes) > 0
    then to_tsquery('simple', array_to_string(array(select quote_literal(l) from unnest(lexemes) l), ' | '))
  end;
begin
  return query
  select s.issue_id,
    case when query is null then 0::real else ts_rank_cd(s.search_tsv, query)::real end,
    case when p_query_embedding is null or s.embedding is null then null::real
      else (1 - (s.embedding operator(extensions.<=>) p_query_embedding))::real end
  from public.issue_search s
  where s.project_id = p_project_id and s.issue_id = any (p_issue_ids);
end;
$$;

revoke all on function public.issue_search_scores(uuid, uuid[], text, extensions.vector) from public, anon, authenticated;
revoke all on function public.sync_issue_search() from public, anon, authenticated;

-- Issues created before this migration get a search row; embeddings are filled by the sweeper.
insert into public.issue_search (issue_id, project_id, search_tsv, content_hash)
select i.id, i.project_id,
  setweight(to_tsvector('english', coalesce(i.title, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(i.product_area, '')), 'B') ||
  setweight(to_tsvector('english', coalesce(i.description, '')), 'C'),
  md5(coalesce(i.title, '') || '|' || coalesce(i.description, '') || '|' || coalesce(i.product_area, ''))
from public.issues i
on conflict (issue_id) do nothing;
