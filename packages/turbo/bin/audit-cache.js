"use strict";

// Compare two values of one input. Each value must produce the same key and
// output twice before we attribute a difference to the input.
const { execFileSync } = require("child_process");
const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// A hook or worktree may set GIT_DIR or GIT_INDEX_FILE. The temporary
// checkout and every child process must use their own repository.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))
);

function run(command, args, cwd, env = cleanEnv) {
  try {
    return execFileSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", command === "git" ? "pipe" : "ignore", "ignore"]
    })?.trim();
  } catch (error) {
    // Task output may contain the value under test.
    throw new Error(
      path.basename(command) +
        " " +
        args[0] +
        " failed (" +
        (error.status ?? error.code) +
        ")"
    );
  }
}

function within(root, file) {
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative) ||
    fs.realpathSync(absolute) !== absolute
  ) {
    throw new Error(
      "Expected a path inside the checkout without symlinks: " + file
    );
  }
  return absolute;
}

function fingerprint(file, stat) {
  if (stat.isDirectory()) return "directory";
  if (!stat.isFile()) throw new Error("Unsupported output type");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    fs.closeSync(fd);
  }
  return (stat.mode & 0o111) + ":" + hash.digest("hex");
}

function snapshot(root, task) {
  if (
    !task.hash ||
    task.execution?.exitCode !== 0 ||
    task.cache?.status !== "MISS" ||
    !task.resolvedTaskDefinition?.cache ||
    !task.outputs?.length
  ) {
    return null;
  }
  const files = new Map();
  for (const name of task.expandedOutputs) {
    if (name === task.logFile) continue;
    const file = within(root, name);
    files.set(name, fingerprint(file, fs.lstatSync(file)));
  }
  return { hash: task.hash, files };
}

function changed(a, b) {
  const names = new Set([...a.files.keys(), ...b.files.keys()]);
  return [...names]
    .filter((name) => a.files.get(name) !== b.files.get(name))
    .sort();
}

function compare([a, b, b2, a2]) {
  if (!a || !a2 || !b || !b2) return { status: "unverified" };
  if (
    a.hash !== a2.hash ||
    b.hash !== b2.hash ||
    changed(a, a2).length ||
    changed(b, b2).length
  ) {
    return { status: "unstable" };
  }
  if (!a.files.size && !b.files.size) return { status: "unverified" };
  if (a.hash !== b.hash) return { status: "key-changed" };
  const paths = changed(a, b);
  return paths.length
    ? { status: "same-key-different-output", hash: a.hash, paths }
    : { status: "unchanged" };
}

function probe({ binary, dir, revision, task, kind, name, value }, variant) {
  const root = path.join(dir, "checkout");
  const cache = path.join(dir, "cache");
  // Reuse the path, never the files. Absolute paths embedded in an artifact
  // should not differ just because a checkout was created in a new directory.
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(cache, { recursive: true, force: true });
  run(
    "git",
    [
      "clone",
      "--quiet",
      "--shared",
      "--no-checkout",
      "--",
      process.cwd(),
      root
    ],
    dir
  );
  run("git", ["checkout", "--quiet", "--detach", revision], root);
  const env = { ...cleanEnv, TURBO_TELEMETRY_DISABLED: "1" };
  if (kind === "--probe-env") {
    if (variant) env[name] = value.toString("utf8");
  } else {
    const target = within(root, name);
    if (!fs.lstatSync(target).isFile()) {
      throw new Error("Expected a tracked file");
    }
    run(
      "git",
      ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", name],
      root
    );
    if (variant) {
      if (fs.readFileSync(target).equals(value)) {
        throw new Error("Provide different file contents");
      }
      fs.writeFileSync(target, value);
    }
  }

  const runs = path.join(root, ".turbo", "runs");
  if (fs.existsSync(runs)) {
    throw new Error("The checkout contains committed run summaries");
  }
  run(
    binary,
    [
      "run",
      task,
      "--skip-infer",
      "--summarize",
      "--cache=local:w",
      "--cache-dir=" + cache,
      "--no-update-notifier",
      "--ui=stream",
      "--output-logs=none"
    ],
    root,
    env
  );
  const summaries = fs
    .readdirSync(runs)
    .filter((file) => file.endsWith(".json"));
  if (summaries.length !== 1) throw new Error("Expected one fresh run summary");
  const summary = JSON.parse(
    fs.readFileSync(path.join(runs, summaries[0]), "utf8")
  );
  const tasks = new Map();
  for (const entry of summary.tasks) {
    if (entry.task !== task) continue;
    const id = entry.taskId || entry.task;
    if (tasks.has(id)) throw new Error("Ambiguous task: " + id);
    tasks.set(id, snapshot(root, entry));
  }
  if (!tasks.size) throw new Error("No matching tasks ran");
  return tasks;
}

function audit(binary, args) {
  const [task, kind, name] = args;
  if (
    args.length !== 3 ||
    !/^[\w][\w:.-]*$/.test(task) ||
    !name ||
    !["--probe-env", "--probe-file"].includes(kind) ||
    process.stdin.isTTY
  ) {
    throw new Error(
      "Usage: turbo audit-cache <task> --probe-env NAME | --probe-file PATH (replacement on stdin)"
    );
  }
  if (
    kind === "--probe-env" &&
    (!/^[A-Za-z_]\w*$/.test(name) ||
      /^(TURBO_|GIT_|NODE_|PATH$|HOME$|TMPDIR$|PWD$)/i.test(name))
  ) {
    throw new Error("Choose an application environment variable");
  }
  if (
    kind === "--probe-file" &&
    (path.isAbsolute(name) ||
      name
        .split(/[\\/]/)
        .some((part) => ["..", ".", ".git", ""].includes(part.toLowerCase())))
  ) {
    throw new Error("Choose a repository-relative tracked file");
  }
  const repo = process.cwd();
  if (run("git", ["rev-parse", "--show-prefix"], repo)) {
    throw new Error("Run from the repository root");
  }
  const revision = run("git", ["rev-parse", "--verify", "HEAD"], repo);
  const value = fs.readFileSync(0);
  if (
    kind === "--probe-env" &&
    (value.includes(0) || process.env[name] === value.toString("utf8"))
  ) {
    throw new Error("Provide a different, NUL-free environment value");
  }
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "turbo-audit-"))
  );
  try {
    const options = {
      binary: path.resolve(binary),
      dir,
      revision,
      task,
      kind,
      name,
      value
    };
    const trials = [false, true, true, false].map((variant) =>
      probe(options, variant)
    );
    const ids = new Set(trials.flatMap((trial) => [...trial.keys()]));
    const results = [...ids].sort().map((id) => {
      const result = compare(trials.map((trial) => trial.get(id)));
      if (result.status === "same-key-different-output") {
        result.suggestion =
          kind === "--probe-env"
            ? "Check env for " +
              name +
              " on the producing task. passThroughEnv does not hash values."
            : "Check inputs for $TURBO_ROOT$/" +
              name +
              " on the producing task and its dependencies.";
      }
      return { task: id, ...result };
    });
    console.log(JSON.stringify({ revision, input: name, results }, null, 2));
    if (results.some((r) => r.status === "same-key-different-output")) return 1;
    if (results.some((r) => ["unverified", "unstable"].includes(r.status))) {
      return 2;
    }
    return 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { audit };
