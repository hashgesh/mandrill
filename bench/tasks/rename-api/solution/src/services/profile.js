import { getUser } from "../api/users.js";

export function profileCard(id) {
  const u = getUser(id);
  return `${u.name} (${u.plan})`;
}
