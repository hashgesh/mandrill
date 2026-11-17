import { fetchUser } from "../api/users.js";

export function monthlyPrice(id) {
  return fetchUser(id).plan === "pro" ? 20 : 0;
}
