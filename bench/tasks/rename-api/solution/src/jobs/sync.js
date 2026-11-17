import * as users from "../api/users.js";

export function syncAll(ids) {
  return ids.map((id) => users.getUser(id).name);
}
