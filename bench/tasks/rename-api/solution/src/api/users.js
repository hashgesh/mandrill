const db = new Map([
  [1, { id: 1, name: "Ada", plan: "pro" }],
  [2, { id: 2, name: "Linus", plan: "free" }],
]);

export function getUser(id) {
  const user = db.get(id);
  if (!user) throw new Error(`no user ${id}`);
  return { ...user };
}

/** @deprecated Use getUser. */
export function fetchUser(id) {
  return getUser(id);
}
