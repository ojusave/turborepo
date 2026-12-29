"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const launcher = path.join(__dirname, "../bin/turbo");
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))
  ),
  TURBO_TELEMETRY_DISABLED: "1",
  BUILD_FLAVOR: "red"
};
const passThroughEnv = ["BUILD_FLAVOR"];

function fixture(
  t,
  config,
  expression = "process.env.BUILD_FLAVOR || 'empty'"
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, value) =>
    fs.writeFileSync(
      path.join(root, file),
      typeof value === "string" ? value : JSON.stringify(value)
    );
  fs.mkdirSync(path.join(root, "packages/a"), { recursive: true });
  write(".gitignore", ".turbo/\ndist/\nnode_modules/\n");
  write("package.json", {
    private: true,
    name: "root",
    packageManager: "npm@11.9.0",
    workspaces: ["packages/*"]
  });
  write("package-lock.json", {
    name: "root",
    lockfileVersion: 3,
    packages: {
      "": { name: "root", workspaces: ["packages/*"] },
      "packages/a": { name: "cache-lab" },
      "node_modules/cache-lab": { resolved: "packages/a", link: true }
    }
  });
  write("packages/a/package.json", {
    name: "cache-lab",
    private: true,
    scripts: { build: "node build.js" }
  });
  write("packages/a/flavor.txt", "red");
  write(
    "packages/a/build.js",
    `
    const fs = require("node:fs");
    fs.mkdirSync("dist", { recursive: true });
    fs.writeFileSync("dist/flag.txt", ${expression});
  `
  );
  write("turbo.json", {
    tasks: { build: { outputs: ["dist/**"], ...config } }
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture"
  );
  return root;
}

function probe(
  root,
  expected,
  kind = "--probe-env",
  name = "BUILD_FLAVOR",
  input = "blue"
) {
  const child = spawnSync(
    process.execPath,
    [launcher, "audit-cache", "build", kind, name],
    {
      cwd: root,
      env,
      encoding: "utf8",
      input
    }
  );
  assert.equal(child.status, expected, child.stderr + child.stdout);
  return child;
}

test("reproduces a stale hit and identifies the affected output without touching it", (t) => {
  const root = fixture(t, { passThroughEnv });
  const file = path.join(root, "packages/a/dist/flag.txt");
  const build = (flavor) =>
    execFileSync(
      process.execPath,
      [
        launcher,
        "run",
        "build",
        "--skip-infer",
        "--no-update-notifier",
        "--cache=local:rw",
        "--ui=stream"
      ],
      {
        cwd: root,
        env: { ...env, BUILD_FLAVOR: flavor }
      }
    );
  build("red");
  fs.unlinkSync(file);
  build("blue");
  assert.equal(fs.readFileSync(file, "utf8"), "red");
  const { stdout } = probe(root, 1);
  const { results } = JSON.parse(stdout);
  assert.equal(results.length, 1);
  assert.equal(results[0].task, "cache-lab#build");
  assert.equal(results[0].status, "same-key-different-output");
  assert.deepEqual(results[0].paths, ["packages/a/dist/flag.txt"]);
  assert.doesNotMatch(stdout, /\b(red|blue)\b/);
  assert.equal(fs.readFileSync(file, "utf8"), "red");
});

test("a declared environment variable changes the key", (t) => {
  const root = fixture(t, { env: passThroughEnv });
  assert.equal(
    JSON.parse(probe(root, 0).stdout).results[0].status,
    "key-changed"
  );
});

test("a changed value that does not affect output stays quiet", (t) => {
  const root = fixture(t, { passThroughEnv }, "'constant'");
  assert.equal(
    JSON.parse(probe(root, 0).stdout).results[0].status,
    "unchanged"
  );
});

test("a tracked file excluded from inputs is probed from HEAD", (t) => {
  const root = fixture(
    t,
    { inputs: ["build.js"] },
    "fs.readFileSync('flavor.txt')"
  );
  const file = "packages/a/flavor.txt";
  fs.writeFileSync(path.join(root, file), "blue");
  const { stdout } = probe(root, 1, "--probe-file", file);
  assert.equal(
    JSON.parse(stdout).results[0].status,
    "same-key-different-output"
  );
  assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "blue");
});

test("unstable output cannot be attributed to the probe", (t) => {
  const root = fixture(
    t,
    { passThroughEnv },
    "require('node:crypto').randomUUID()"
  );
  assert.equal(JSON.parse(probe(root, 2).stdout).results[0].status, "unstable");
});

test("task logs alone do not establish stable output", (t) => {
  const root = fixture(t, { passThroughEnv, outputs: [] });
  assert.equal(
    JSON.parse(probe(root, 2).stdout).results[0].status,
    "unverified"
  );
});

test("invalid or unchanged probes fail before running the task", (t) => {
  const root = fixture(t, { passThroughEnv });
  for (const file of ["../outside", ".git/HEAD", "missing"]) {
    assert.match(probe(root, 2, "--probe-file", file).stderr, /Cache audit/);
  }
  assert.match(probe(root, 2, "--probe-env", "PATH").stderr, /application/);
  assert.match(
    probe(root, 2, "--probe-env", "BUILD_FLAVOR", "red").stderr,
    /different/
  );
});

test("the default file inputs account for the tracked file", (t) => {
  const root = fixture(t, {}, "fs.readFileSync('flavor.txt')");
  const { stdout } = probe(root, 0, "--probe-file", "packages/a/flavor.txt");
  assert.equal(JSON.parse(stdout).results[0].status, "key-changed");
});

test("a failed build cannot leak its output or pass verification", (t) => {
  const root = fixture(
    t,
    { passThroughEnv },
    "(() => { throw Error(process.env.BUILD_FLAVOR) })()"
  );
  const { stdout, stderr } = probe(root, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /run failed/);
  assert.doesNotMatch(stderr, /\bred\b/);
});

test("disabled caching makes a task unverifiable", (t) => {
  const root = fixture(t, { passThroughEnv, cache: false });
  const { stdout } = probe(root, 2);
  assert.equal(JSON.parse(stdout).results[0].status, "unverified");
});
