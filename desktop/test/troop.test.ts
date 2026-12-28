import { describe, expect, it } from "vitest";
import { AGENTS } from "../../src/tui/agents.js";
import { speciesOf } from "../src/window/troop.js";

describe("the agents' portraits", () => {
  it("give each of the pipeline's agents an animal of its own, and Mandrill its own portrait", () => {
    const others = AGENTS.filter((a) => a !== "Mandrill" && a !== "Vervet");
    expect(others.map(speciesOf)).toEqual(others.map((a) => a.toLowerCase()));
    expect(speciesOf("Mandrill")).toBeNull();
    expect(speciesOf("Vervet")).toBe("guenon"); // which a vervet is
  });

  it("take a hired agent's animal from its name, and a guenon for one that has no portrait", () => {
    expect(["colobus-migrations", "tamarin-css", "saki-a-b", "lemur-docs", "constructor-x"].map(speciesOf)).toEqual(["colobus", "tamarin", "saki", "guenon", "guenon"]);
  });
});
