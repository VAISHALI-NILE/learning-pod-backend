// Shared SQL fragments and loaders. The viewer's user id is always $1 in
// POD_SELECT so each row carries the viewer's relationship to the pod.

// JSON object with the public fields of a user row aliased as `a`.
const person = (a) =>
  `json_build_object('id', ${a}.id, 'first_name', ${a}.first_name, 'last_name', ${a}.last_name, 'avatar_file_id', ${a}.avatar_file_id)`;

const POD_SELECT = `
  select p.id, p.name, p.description, p.subject, p.tags, p.goals, p.is_public, p.join_policy,
         p.schedule, p.max_members, p.invite_code, p.created_by, p.created_at, p.updated_at,
         (select count(*)::int from pod_members m where m.pod_id = p.id) as member_count,
         ${person("o")} as owner,
         exists (select 1 from pod_members m where m.pod_id = p.id and m.user_id = $1) as viewer_is_member,
         exists (select 1 from join_requests j where j.pod_id = p.id and j.user_id = $1
                   and j.status = 'pending' and j.type = 'request') as viewer_requested,
         exists (select 1 from join_requests j where j.pod_id = p.id and j.user_id = $1
                   and j.status = 'pending' and j.type = 'invite') as viewer_invited
  from pods p join users o on o.id = p.created_by`;

const SESSION_SELECT = `
  select s.*, p.name as pod_name, ${person("cu")} as creator,
         coalesce((select json_agg(${person("u")} order by a.created_at)
                   from session_attendees a join users u on u.id = a.user_id
                   where a.session_id = s.id), '[]'::json) as attendees,
         coalesce((select json_agg(json_build_object('user', ${person("u")}, 'note', c.note, 'at', c.at) order by c.at)
                   from session_checkins c join users u on u.id = c.user_id
                   where c.session_id = s.id), '[]'::json) as checkins
  from study_sessions s
  join pods p on p.id = s.pod_id
  join users cu on cu.id = s.created_by`;

async function loadPodRow(client, podId, viewerId) {
  return client.one(`${POD_SELECT} where p.id = $2`, [viewerId, podId]);
}

async function loadSessionRow(client, sessionId) {
  return client.one(`${SESSION_SELECT} where s.id = $1`, [sessionId]);
}

module.exports = { person, POD_SELECT, SESSION_SELECT, loadPodRow, loadSessionRow };
