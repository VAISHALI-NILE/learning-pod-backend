const { db } = require("../db");
const { loadPodRow } = require("../db/queries");
const { assertId } = require("../lib/ids");
const { notFound, forbidden } = require("../lib/errors");

// Load a pod and enforce who may see / act on it.
// - level "view": public pods are visible to any signed-in user; private pods only to members.
// - level "member": must be a member (owner included).
// - level "owner": must be the creator.
// The returned row has is_owner / is_member flags for the viewer.
async function loadPod(podId, user, level = "view", client = db) {
  assertId(String(podId), "Pod");
  const pod = await loadPodRow(client, podId, user.id);
  if (!pod) throw notFound("Pod not found.");
  pod.is_owner = String(pod.created_by) === String(user.id);
  pod.is_member = pod.is_owner || pod.viewer_is_member;
  // Private pods do not exist as far as non-members are concerned.
  if (!pod.is_public && !pod.is_member) throw notFound("Pod not found.");
  if (level === "member" && !pod.is_member) throw forbidden("Join this pod to do that.");
  if (level === "owner" && !pod.is_owner) throw forbidden("Only the pod owner can do that.");
  return pod;
}

module.exports = { loadPod };
