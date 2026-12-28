/** Text an agent wrote, without what would move the cursor or hide part of it from the user. */
export const plain = (text: string): string => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "\ufffd").replaceAll("\t", " ");
