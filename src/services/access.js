const Pod = require("../models/pods");
const { assertId } = require("../lib/objectId");
const { notFound, forbidden } = require("../lib/errors");

// Load a pod and enforce who may see / act on it.
// - level "view": public pods are visible to any signed-in user; private pods only to members.
// - level "member": must be a member (owner included).
// - level "owner": must be the creator.
async function loadPod(podId, user, level = "view", projection) {
  assertId(podId, "Pod");
  const pod = await Pod.findById(podId, projection);
  if (!pod) throw notFound("Pod not found.");
  const isMember = pod.isMember(user._id) || pod.isOwner(user._id);
  // Private pods do not exist as far as non-members are concerned.
  if (!pod.is_public && !isMember) throw notFound("Pod not found.");
  if (level === "member" && !isMember) throw forbidden("Join this pod to do that.");
  if (level === "owner" && !pod.isOwner(user._id)) throw forbidden("Only the pod owner can do that.");
  return pod;
}

module.exports = { loadPod };
