import { fetchUser } from "../api/users.js";

export function profileCard(id) {
  const u = fetchUser(id);
  return `${u.name} (${u.plan})`;
}
