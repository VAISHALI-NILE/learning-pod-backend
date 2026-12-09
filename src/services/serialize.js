// Serializers define exactly which fields leave the API. Email, password
// hashes, reset tokens and invite codes are never included in public shapes.

function avatarUrl(user) {
  if (!user) return null;
  if (user.avatar_file) return `/api/users/${user._id}/avatar?v=${String(user.avatar_file).slice(-6)}`;
  return null;
}

function publicUser(user) {
  if (!user || !user._id) return null;
  return {
    id: String(user._id),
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

function podSummary(pod, viewerId, extra = {}) {
  const isMember = viewerId ? pod.members?.some((m) => String(m.user_id?._id || m.user_id) === String(viewerId)) : false;
  const owner = pod.created_by && pod.created_by.first_name ? publicUser(pod.created_by) : null;
  return {
    id: String(pod._id),
    name: pod.pod_name,
    description: pod.pod_description || "",
    subject: pod.subject || "",
    tags: pod.tags || [],
    goals: pod.goals || [],
    is_public: Boolean(pod.is_public),
    join_policy: pod.join_policy || "approval",
    schedule: pod.schedule || "",
    max_members: pod.max_members || 30,
    member_count: pod.members ? pod.members.length : pod.member_count || 0,
    owner,
    owner_id: String(pod.created_by?._id || pod.created_by),
    created_at: pod.created_at,
    membership: viewerId
      ? String(pod.created_by?._id || pod.created_by) === String(viewerId)
        ? "owner"
        : isMember
          ? "member"
          : extra.pendingRequest
            ? "requested"
            : extra.pendingInvite
              ? "invited"
              : "none"
      : "none",
  };
}

function sessionView(session, viewerId) {
  const attendees = session.attendees || [];
  const checkins = session.checkins || [];
  return {
    id: String(session._id),
    pod: session.pod && session.pod.pod_name
      ? { id: String(session.pod._id), name: session.pod.pod_name }
      : { id: String(session.pod) },
    title: session.title,
    topic: session.topic || "",
    description: session.description || "",
    starts_at: session.starts_at,
    ends_at: new Date(new Date(session.starts_at).getTime() + (session.duration_minutes || 60) * 60000),
    duration_minutes: session.duration_minutes,
    location: session.location || "",
    status: session.status,
    created_by: session.created_by && session.created_by.first_name ? publicUser(session.created_by) : { id: String(session.created_by) },
    attendee_count: attendees.length,
    attendees: attendees.filter((a) => a && a.first_name).map(publicUser),
    going: viewerId ? attendees.some((a) => String(a._id || a) === String(viewerId)) : false,
    checked_in: viewerId ? checkins.some((c) => String(c.user?._id || c.user) === String(viewerId)) : false,
    checkin_count: checkins.length,
    checkins: checkins.filter((c) => c.user && c.user.first_name).map((c) => ({ user: publicUser(c.user), note: c.note, at: c.at })),
  };
}

module.exports = { publicUser, profileUser, selfUser, podSummary, sessionView, avatarUrl };
