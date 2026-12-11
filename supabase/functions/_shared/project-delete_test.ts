import { assertEquals } from "jsr:@std/assert@1";
import { projectDeleteConfirmationMatches } from "./project-delete.ts";

Deno.test("project delete confirmation requires an exact name match", () => {
  assertEquals(projectDeleteConfirmationMatches("TrailVerse", "TrailVerse"), true);
  assertEquals(projectDeleteConfirmationMatches("TrailVerse", " TrailVerse "), true);
  assertEquals(projectDeleteConfirmationMatches("TrailVerse", "trailverse"), false);
  assertEquals(projectDeleteConfirmationMatches("TrailVerse", "Trail"), false);
  assertEquals(projectDeleteConfirmationMatches("TrailVerse", ""), false);
});
