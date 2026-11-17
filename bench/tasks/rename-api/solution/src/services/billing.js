import { getUser } from "../api/users.js";

export function monthlyPrice(id) {
  return getUser(id).plan === "pro" ? 20 : 0;
}
