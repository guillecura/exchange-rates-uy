import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installSkill, SKILL_SOURCE, skillState } from "../src/skill.ts";

const SOURCE = readFileSync(join(SKILL_SOURCE, "SKILL.md"), "utf8");

function project() {
  return mkdtempSync(join(tmpdir(), "rates-skill-"));
}

function io(answer: boolean) {
  const said: string[] = [];
  const asked: string[] = [];
  return { said, asked, ask: async (q: string) => (asked.push(q), answer), say: (l: string) => void said.push(l) };
}

test("the skill: frontmatter with a name and a description, for npx skills add as for Claude Code", () => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(SOURCE)?.[1] ?? "";
  assert.match(front, /^name: exchange-rates-uy$/m);
  assert.match(front, /^description: .{40,}$/m);
});

test("skill: copied into .claude/skills/exchange-rates-uy; a second run finds it the same and writes nothing", async () => {
  const cwd = project();
  try {
    const first = io(true);
    assert.equal(await installSkill(first, { cwd }), 0);
    assert.equal(readFileSync(join(cwd, ".claude/skills/exchange-rates-uy/SKILL.md"), "utf8"), SOURCE);
    assert.equal(first.asked.length, 0);
    const second = io(true);
    await installSkill(second, { cwd });
    assert.equal(second.asked.length, 0);
    assert.match(second.said[0] ?? "", /already/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("skill: a copy that differs is replaced only after a yes", async () => {
  const cwd = project();
  const file = join(cwd, ".claude/skills/exchange-rates-uy/SKILL.md");
  try {
    mkdirSync(join(cwd, ".claude/skills/exchange-rates-uy"), { recursive: true });
    writeFileSync(file, "edited");
    assert.equal(skillState(SKILL_SOURCE, join(cwd, ".claude/skills/exchange-rates-uy")), "different");
    const no = io(false);
    await installSkill(no, { cwd });
    assert.equal(no.asked.length, 1);
    assert.equal(readFileSync(file, "utf8"), "edited");
    await installSkill(io(true), { cwd });
    assert.equal(readFileSync(file, "utf8"), SOURCE);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("skill --dir: another agent's folder, relative to the project or absolute", async () => {
  const cwd = project();
  const elsewhere = project();
  try {
    await installSkill(io(true), { cwd, dir: ".agents/skills" });
    assert.equal(readFileSync(join(cwd, ".agents/skills/exchange-rates-uy/SKILL.md"), "utf8"), SOURCE);
    await installSkill(io(true), { cwd, dir: elsewhere });
    assert.equal(readFileSync(join(elsewhere, "exchange-rates-uy/SKILL.md"), "utf8"), SOURCE);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
