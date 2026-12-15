-- Learning Pod schema (PostgreSQL 13+). Applied automatically on startup.

create table users (
  id uuid primary key default gen_random_uuid(),
  first_name text not null,
  last_name text not null,
  email text not null unique,
  password_hash text not null,
  role text not null default 'student' check (role in ('student', 'teacher')),
  avatar_file_id uuid,
  institution text not null default '',
  academic_level text not null default '',
  bio text not null default '',
  interests text[] not null default '{}',
  show_institution boolean not null default true,
  discoverable boolean not null default true,
  onboarded boolean not null default false,
  token_version integer not null default 0,
  reset_token_hash text,
  reset_token_expires timestamptz,
  legacy_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table pods (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null default '',
  subject text not null default '',
  tags text[] not null default '{}',
  goals text[] not null default '{}',
  is_public boolean not null default true,
  join_policy text not null default 'approval' check (join_policy in ('open', 'approval')),
  schedule text not null default '',
  max_members integer not null default 30 check (max_members between 2 and 200),
  invite_code text not null unique,
  created_by uuid not null references users(id) on delete cascade,
  legacy_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index pods_public_created_idx on pods (is_public, created_at desc);
create index pods_created_by_idx on pods (created_by);
create index pods_tags_idx on pods using gin (tags);

create table pod_members (
  pod_id uuid not null references pods(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  pod_role text not null default 'member' check (pod_role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (pod_id, user_id)
);
create index pod_members_user_idx on pod_members (user_id);

create table join_requests (
  id uuid primary key default gen_random_uuid(),
  pod_id uuid not null references pods(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  type text not null default 'request' check (type in ('request', 'invite')),
  invited_by uuid references users(id) on delete set null,
  message text not null default '',
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'cancelled')),
  decided_by uuid references users(id) on delete set null,
  decided_at timestamptz,
  legacy_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Only one open request/invite per user and pod.
create unique index join_requests_one_pending on join_requests (pod_id, user_id) where status = 'pending';
create index join_requests_user_idx on join_requests (user_id, status);

create table study_sessions (
  id uuid primary key default gen_random_uuid(),
  pod_id uuid not null references pods(id) on delete cascade,
  title text not null,
  topic text not null default '',
  description text not null default '',
  starts_at timestamptz not null,
  duration_minutes integer not null default 60 check (duration_minutes between 15 and 480),
  location text not null default '',
  created_by uuid not null references users(id) on delete cascade,
  status text not null default 'scheduled' check (status in ('scheduled', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index study_sessions_pod_start_idx on study_sessions (pod_id, starts_at);

create table session_attendees (
  session_id uuid not null references study_sessions(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (session_id, user_id)
);
create index session_attendees_user_idx on session_attendees (user_id);

create table session_checkins (
  session_id uuid not null references study_sessions(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  note text not null default '',
  at timestamptz not null default now(),
  primary key (session_id, user_id)
);

-- Small binary files (avatars, shared study files). Size limits are enforced on upload.
create table stored_files (
  id uuid primary key default gen_random_uuid(),
  data bytea not null,
  content_type text not null,
  size integer not null,
  file_name text not null default 'file',
  owner_id uuid not null references users(id) on delete cascade,
  purpose text not null check (purpose in ('avatar', 'resource')),
  pod_id uuid references pods(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index stored_files_pod_idx on stored_files (pod_id) where pod_id is not null;
alter table users add constraint users_avatar_fk foreign key (avatar_file_id) references stored_files(id) on delete set null;

create table pod_posts (
  id uuid primary key default gen_random_uuid(),
  pod_id uuid not null references pods(id) on delete cascade,
  author_id uuid not null references users(id) on delete cascade,
  kind text not null default 'discussion' check (kind in ('discussion', 'announcement')),
  body text not null,
  hidden boolean not null default false,
  legacy_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index pod_posts_pod_idx on pod_posts (pod_id, created_at desc);

create table resources (
  id uuid primary key default gen_random_uuid(),
  pod_id uuid not null references pods(id) on delete cascade,
  title text not null,
  note text not null default '',
  folder text not null default 'General',
  kind text not null check (kind in ('link', 'file')),
  url text,
  file_id uuid references stored_files(id) on delete set null,
  file_name text,
  file_size integer,
  content_type text,
  uploaded_by uuid not null references users(id) on delete cascade,
  legacy_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index resources_pod_idx on resources (pod_id, created_at desc);

create table notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  type text not null,
  actor_id uuid references users(id) on delete set null,
  pod_id uuid references pods(id) on delete cascade,
  session_id uuid references study_sessions(id) on delete set null,
  join_request_id uuid references join_requests(id) on delete set null,
  text text not null default '',
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index notifications_user_idx on notifications (user_id, created_at desc);

create table activities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  pod_id uuid references pods(id) on delete set null,
  session_id uuid references study_sessions(id) on delete set null,
  type text not null,
  label text not null default '',
  created_at timestamptz not null default now()
);
create index activities_user_idx on activities (user_id, created_at desc);

create table study_goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  title text not null,
  done boolean not null default false,
  done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index study_goals_user_idx on study_goals (user_id, done, created_at desc);

create table reports (
  id uuid primary key default gen_random_uuid(),
  target_type text not null check (target_type in ('post', 'resource')),
  target_id uuid not null,
  pod_id uuid not null references pods(id) on delete cascade,
  reporter_id uuid not null references users(id) on delete cascade,
  reason text not null,
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (target_id, reporter_id)
);
create index reports_pod_idx on reports (pod_id, status);
