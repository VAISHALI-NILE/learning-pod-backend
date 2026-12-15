// Serializers define exactly which fields leave the API. Email, password
// hashes, reset tokens and invite codes are never included in public shapes.

function avatarUrl(user) {
  if (!user || !user.avatar_file_id) return null;
  return `/api/users/${user.id}/avatar?v=${String(user.avatar_file_id).slice(0, 8)}`;
}

function publicUser(user) {
  if (!user || !user.id) return null;
  return {
    id: String(user.id),
    first_name: user.first_name,
    last_name: user.last_name,
    name: `${user.first_name || ""} ${user.last_name || ""}`.trim(),
    avatar_url: avatarUrl(user),
  };
}

function profileUser(user) {
  return {
    ...publicUser(user),
    bio: user.bio || "",
    interests: user.interests || [],
    academic_level: user.academic_level || "",
    institution: user.show_institution ? user.institution || "" : "",
    joined_at: user.created_at,
  };
}

function selfUser(user) {
  return {
    ...publicUser(user),
    email: user.email,
    role: user.role || "student",
    bio: user.bio || "",
    interests: user.interests || [],
    academic_level: user.academic_level || "",
    institution: user.institution || "",
    show_institution: user.show_institution !== false,
    discoverable: user.discoverable !== false,
    onboarded: Boolean(user.onboarded),
    created_at: user.created_at,
  };
}

// `pod` is a row from POD_SELECT (see db/queries.js), which includes the
// viewer's relationship to the pod.
function podSummary(pod, viewerId) {
  const ownerId = String(pod.created_by);
  let membership = "none";
  if (viewerId) {
    if (ownerId === String(viewerId)) membership = "owner";
    else if (pod.viewer_is_member) membership = "member";
    else if (pod.viewer_requested) membership = "requested";
    else if (pod.viewer_invited) membership = "invited";
  }
  return {
    id: String(pod.id),
    name: pod.name,
    description: pod.description || "",
    subject: pod.subject || "",
    tags: pod.tags || [],
    goals: pod.goals || [],
    is_public: Boolean(pod.is_public),
    join_policy: pod.join_policy || "approval",
    schedule: pod.schedule || "",
    max_members: pod.max_members || 30,
    member_count: pod.member_count || 0,
    owner: pod.owner ? publicUser(pod.owner) : null,
    owner_id: ownerId,
    created_at: pod.created_at,
    membership,
  };
}

// `session` is a row from SESSION_SELECT.
function sessionView(session, viewerId) {
  const attendees = session.attendees || [];
  const checkins = session.checkins || [];
  const viewer = viewerId ? String(viewerId) : null;
  const starts = new Date(session.starts_at);
  return {
    id: String(session.id),
    pod: { id: String(session.pod_id), name: session.pod_name },
    title: session.title,
    topic: session.topic || "",
    description: session.description || "",
    starts_at: starts,
    ends_at: new Date(starts.getTime() + (session.duration_minutes || 60) * 60000),
    duration_minutes: session.duration_minutes,
    location: session.location || "",
    status: session.status,
    created_by: session.creator ? publicUser(session.creator) : { id: String(session.created_by) },
    attendee_count: attendees.length,
    attendees: attendees.map(publicUser),
    going: viewer ? attendees.some((a) => a.id === viewer) : false,
    checked_in: viewer ? checkins.some((c) => c.user && c.user.id === viewer) : false,
    checkin_count: checkins.length,
    checkins: checkins.map((c) => ({ user: publicUser(c.user), note: c.note, at: c.at })),
  };
}

const activityView = (a) => ({
  id: String(a.id), type: a.type, label: a.label, created_at: a.created_at,
  pod: a.pod_id && a.pod_name ? { id: String(a.pod_id), name: a.pod_name } : null,
});

module.exports = { publicUser, profileUser, selfUser, podSummary, sessionView, activityView, avatarUrl };
