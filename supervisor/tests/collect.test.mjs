import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSessions, MINI_SCRIPT, parseMiniRecords, parseTmuxRow } from "../lib/collect.mjs";
import { epochOf, fail, fakeRunner, iso, NOW, ok, tempWorktree } from "./helpers.mjs";

function laneRunner({ listing, worktree, status = " M notes.md\0" }) {
  return fakeRunner([
    (command, args) => (command === "tmux" && args[0] === "ls" ? ok(listing) : null),
    (command, args) => (command === "tmux" && args[0] === "capture-pane" ? ok("agent pane output") : null),
    (command, args) => {
      if (command !== "git") return null;
      const sub = args[2];
      if (sub === "rev-parse" && args[3] === "--abbrev-ref") return ok("feat/alpha\n");
      if (sub === "rev-parse") return ok("abc1234\n");
      if (sub === "config") return ok("https://github.com/jjongguet/gjc-plugin.git\n");
      if (sub === "status") return ok(status);
      if (sub === "log") {
        const format = args.find(arg => arg.startsWith("--format=")) ?? "";
        if (format === "--format=%cI%n%s") return ok(`${iso(40)}\nfeat: land the thing\n`);
        const since = Number((args[args.indexOf("--since") + 1] ?? "").replace("@", ""));
        if (since === epochOf(45)) return ok("a\nb\nc\n");
        if (since === epochOf(10)) return ok("a\n");
      }
      return ok("");
    },
  ]);
}

test("lane facts come from the pane working directory, not the session name", async () => {
  const worktree = tempWorktree({ dirty: ["notes.md"] });
  const listing = [`lane-alpha\t${epochOf(45)}\t${worktree}\tgjc`, `gjc-unrelated\t${epochOf(45)}\t/tmp\tbash`].join("\n");
  const runner = laneRunner({ listing, worktree });
  const { sessions, errors } = await collectSessions({ runner, now: NOW, includeMini: false });

  assert.equal(errors.length, 0);
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.id, "lane:alpha");
  assert.equal(session.tmuxSession, "lane-alpha");
  assert.equal(session.worktree, worktree);
  assert.equal(session.worktreePresent, true);
  assert.equal(session.branch, "feat/alpha");
  assert.equal(session.sha, "abc1234");
  assert.equal(session.remote, "https://github.com/jjongguet/gjc-plugin.git");
  assert.equal(session.ageMinutes, 45);
  assert.equal(session.commitsSinceStart, 3);
  assert.equal(session.commitsLastWindow, 1);
  assert.equal(session.dirty, 1);
  assert.equal(session.lastCommit.at, iso(40));
  assert.equal(session.lastCommit.subject, "feat: land the thing");
  assert.equal(session.lastActivityAt !== null, true);
  assert.equal(session.paneDigest.length, 16);
  assert.deepEqual(session.errors, []);
});

test("a lane whose worktree vanished is reported, not dropped", async () => {
  const listing = `lane-gone\t${epochOf(50)}\t/definitely/not/a/worktree\tgjc`;
  const runner = laneRunner({ listing, worktree: "/definitely/not/a/worktree" });
  const { sessions } = await collectSessions({ runner, now: NOW, includeMini: false });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].worktreePresent, false);
  assert.equal(sessions[0].ageMinutes, 50);
  assert.deepEqual(sessions[0].errors, ["worktree_missing"]);
});

test("a failing tmux listing is a recorded error, not a crash", async () => {
  const runner = fakeRunner([(command) => (command === "tmux" ? fail("command_not_found") : null)]);
  const { sessions, errors } = await collectSessions({ runner, now: NOW, includeMini: false });
  assert.deepEqual(sessions, []);
  assert.deepEqual(errors, [{ target: "lane", error: "command_not_found" }]);
});

test("an unreachable mini host is a recorded error and the run continues", async () => {
  const runner = fakeRunner([
    (command, args) => (command === "tmux" && args[0] === "ls" ? ok("") : null),
    (command) => (command === "ssh" ? fail("timeout") : null),
  ]);
  const { sessions, errors } = await collectSessions({ runner, now: NOW, miniHost: "macmini" });
  assert.deepEqual(sessions, []);
  assert.deepEqual(errors, [{ target: "mini", error: "timeout" }]);
});

test("mini records parse into sessions with the tmux age when a session matches the checkout", async () => {
  const origin = "/srv/jjongguet";
  const remoteOutput = [
    `origin\t${origin}`,
    `repo\tshortform_studio_shorts\tfeat/shorts-contract\t2\t4\t2026-10-27T00:00:00+09:00\tfeat: contract\tabc123\thttps://github.com/jjongguet-org/shortform_studio_shorts.git`,
    `tmux\tgjc-shorts\t${epochOf(30)}\t${origin}/shortform_studio_shorts`,
  ].join("\n");
  const runner = fakeRunner([
    (command, args) => (command === "tmux" && args[0] === "ls" ? ok("") : null),
    (command) => (command === "ssh" ? ok(remoteOutput) : null),
  ]);
  const { sessions, errors } = await collectSessions({ runner, now: NOW, miniHost: "macmini" });
  assert.deepEqual(errors, []);
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.id, "mini:shortform_studio_shorts");
  assert.equal(session.worktree, `${origin}/shortform_studio_shorts`);
  assert.equal(session.branch, "feat/shorts-contract");
  assert.equal(session.commitsLastWindow, 2);
  assert.equal(session.dirty, 4);
  assert.equal(session.ageMinutes, 30);
  assert.equal(session.sha, "abc123");
  assert.equal(session.remote, "https://github.com/jjongguet-org/shortform_studio_shorts.git");
});

test("mini worktree records under <repo>/.worktrees/* and ~/.gjc/agent/.worktrees/* keep exact paths and tmux matching", async () => {
  const origin = "/srv/jjongguet";
  const agentWorktree = "/srv/.gjc/agent/.worktrees/jjo-4290";
  const repoWorktree = `${origin}/infra/.worktrees/jjo-4280`;
  const remoteOutput = [
    `origin\t${origin}`,
    `repo\tinfra\tjjo-4280\t1\t0\t2026-10-27T01:30:00+09:00\tfix: sync\tabc123\thttps://github.com/jjongguet-org/infra.git\t1\t${epochOf(25)}\t${repoWorktree}`,
    `repo\tagent-config\tjjo-4290\t0\t2\t2026-10-27T01:00:00+09:00\tchore: rules\tdef456\thttps://github.com/jjongguet-org/agent-config.git\t\t\t${agentWorktree}`,
    `tmux\tgjc-infra\t${epochOf(25)}\t${repoWorktree}`,
  ].join("\n");
  const runner = fakeRunner([
    (command, args) => (command === "tmux" && args[0] === "ls" ? ok("") : null),
    (command) => (command === "ssh" ? ok(remoteOutput) : null),
  ]);
  const { sessions, errors } = await collectSessions({ runner, now: NOW, miniHost: "macmini" });
  assert.deepEqual(errors, []);
  assert.equal(sessions.length, 2);

  const [infraWt, agentWt] = sessions;
  assert.equal(infraWt.id, "mini:infra/jjo-4280");
  assert.equal(infraWt.name, "infra/jjo-4280");
  assert.equal(infraWt.worktree, repoWorktree);
  assert.equal(infraWt.tmuxSession, "gjc-infra");
  assert.equal(infraWt.tmuxAlive, true);
  assert.equal(infraWt.ageMinutes, 25);

  assert.equal(agentWt.id, "mini:agent-config/jjo-4290");
  assert.equal(agentWt.name, "agent-config/jjo-4290");
  assert.equal(agentWt.worktree, agentWorktree);
  assert.equal(agentWt.tmuxSession, null);
  assert.equal(agentWt.tmuxAlive, null);
});

test("MINI_SCRIPT scans <repo>/.worktrees/* and ~/.gjc/agent/.worktrees/* without lanes/*", (t) => {
  assert.doesNotMatch(MINI_SCRIPT, /\/lanes\//);
  const home = mkdtempSync(path.join(os.tmpdir(), "supervisor-mini-script-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const origin = path.join(home, "jjongguet");
  const infraDir = path.join(origin, "infra");
  const shortsDir = path.join(origin, "shortform_studio_shorts");
  const agentDir = path.join(home, ".gjc", "agent");
  mkdirSync(origin, { recursive: true });
  mkdirSync(path.dirname(agentDir), { recursive: true });

  const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  const initRepo = (dir, remote) => {
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    git(dir, ["remote", "add", "origin", remote]);
    writeFileSync(path.join(dir, "README.md"), "init\n");
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-m", "init"]);
  };

  initRepo(infraDir, "https://github.com/jjongguet-org/infra.git");
  const infraWt = path.join(infraDir, ".worktrees", "jjo-10");
  git(infraDir, ["worktree", "add", "-b", "jjo-10", infraWt]);

  initRepo(shortsDir, "https://github.com/jjongguet-org/shortform_studio_shorts.git");
  git(shortsDir, ["checkout", "-b", "leftover-branch"]);

  initRepo(agentDir, "https://github.com/jjongguet-org/agent-config.git");
  const agentWt = path.join(agentDir, ".worktrees", "jjo-20");
  git(agentDir, ["worktree", "add", "-b", "jjo-20", agentWt]);

  const stdout = execFileSync("sh", ["-c", MINI_SCRIPT], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  });
  const parsed = parseMiniRecords(stdout);
  assert.equal(parsed.origin, origin);
  assert.equal(parsed.repos.length, 2);

  const byBranch = new Map(parsed.repos.map(r => [r.branch, r]));
  assert.equal(byBranch.has("leftover-branch"), false);
  assert.equal(byBranch.get("jjo-10")?.repo, "infra");
  assert.equal(byBranch.get("jjo-10")?.worktree, infraWt);
  assert.equal(byBranch.get("jjo-20")?.repo, "agent-config");
  assert.equal(byBranch.get("jjo-20")?.worktree, agentWt);
});

test("parseMiniRecords keeps usable rows and ignores noise", () => {
  const origin = "/srv/jjongguet";
  const parsed = parseMiniRecords(["", "noise", "repo\tonly-three\tfields", `origin\t${origin}`].join("\n"));
  assert.equal(parsed.origin, origin);
  assert.deepEqual(parsed.repos, []);
  assert.deepEqual(parsed.tmux, []);
});

test("parseTmuxRow rejects rows without a name", () => {
  assert.equal(parseTmuxRow(""), null);
  assert.deepEqual(parseTmuxRow("lane-x\t100\t/tmp\tzsh"), {
    name: "lane-x",
    createdMs: 100_000,
    panePath: "/tmp",
    paneCommand: "zsh",
  });
});
