import { fetchUser as loadUser } from "../api/users.js";

export function show(id) {
  return JSON.stringify(loadUser(id));
}
