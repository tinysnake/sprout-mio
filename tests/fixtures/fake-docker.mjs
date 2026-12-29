#!/usr/bin/env node
/**
 * A stateful Docker CLI double for provider tests. It persists containers, volumes and
 * their files under SPROUT_FAKE_DOCKER_STATE, and executes `docker exec` commands against
 * the volume directory. It never talks to a real Docker daemon.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const state = process.env.SPROUT_FAKE_DOCKER_STATE;
if (!state) {
  process.stderr.write("SPROUT_FAKE_DOCKER_STATE is required\n");
  process.exit(2);
}
const containersDir = join(state, "containers");
const volumesDir = join(state, "volumes");
const namesDir = join(state, "names");
const procsDir = join(state, "procs");
for (const dir of [containersDir, volumesDir, namesDir, procsDir]) {
  mkdirSync(dir, { recursive: true });
}
const argv = process.argv.slice(2);
appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify({ argv })}\n`);

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function containerPath(id) {
  if (/^[0-9a-f]{12,64}$/.test(id)) return join(containersDir, `${id}.json`);
  const namePath = join(namesDir, id);
  if (!existsSync(namePath)) return null;
  return join(containersDir, `${readFileSync(namePath, "utf8").trim()}.json`);
}

function findContainer(id) {
  const path = containerPath(id);
  if (!path) return null;
  const container = readJson(path);
  return container ? { container, path } : null;
}

function saveContainer(container) {
  writeJson(join(containersDir, `${container.id}.json`), container);
  writeFileSync(join(namesDir, container.name), container.id);
}

function listContainers() {
  return readdirSync(containersDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson(join(containersDir, name)))
    .filter(Boolean);
}

function resolveVolume(name) {
  return readJson(join(volumesDir, `${name}.json`));
}

function saveVolume(name, labels) {
  mkdirSync(join(volumesDir, name), { recursive: true });
  writeJson(join(volumesDir, `${name}.json`), { Name: name, Labels: labels ?? {} });
}

function procsFor(containerId) {
  const dir = join(procsDir, containerId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function listProcesses(containerId) {
  const dir = procsFor(containerId);
  const result = [{ pid: 1, command: "sprout-entrypoint" }];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const entry = readJson(join(dir, name));
    if (!entry) continue;
    try {
      process.kill(entry.pid, 0);
      result.push({ pid: entry.pid, command: entry.command });
    } catch {
      rmSync(join(dir, name), { force: true });
    }
  }
  return result.sort((left, right) => left.pid - right.pid);
}

function parseFlags(args, valueFlags, booleanFlags) {
  const values = new Map();
  const booleans = new Set();
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (booleanFlags.has(arg)) {
      booleans.add(arg);
      continue;
    }
    if (valueFlags.has(arg)) {
      values.set(arg, args[index + 1] ?? "");
      index += 1;
      continue;
    }
    break;
  }
  return { values, booleans, rest: args.slice(index) };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const imageFlag = process.env.SPROUT_FAKE_DOCKER_IMAGE_MISMATCH === "1";
if (process.env.SPROUT_FAKE_DOCKER_DOWN === "1" && argv[0] !== "info") {
  fail(
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
  );
}

const command = argv[0];

if (command === "info") {
  process.stdout.write(imageFlag ? "fake-docker-mismatch\n" : "fake-docker\n");
  process.exit(0);
}

if (command === "version") {
  process.stdout.write("fake-docker 1.0\n");
  process.exit(0);
}

if (command === "image" && argv[1] === "inspect") {
  const image = argv.at(-1);
  if (!/@sha256:[0-9a-f]{64}$/.test(image ?? "")) {
    fail(`Error response from daemon: No such image: ${image}`);
  }
  const digest = image.slice(image.indexOf("@") + 1);
  const repo = image.slice(0, image.indexOf("@"));
  process.stdout.write(`${repo}@${imageFlag ? `sha256:${"0".repeat(64)}` : digest}\n`);
  process.exit(0);
}

if (command === "volume") {
  const sub = argv[1];
  if (sub === "create") {
    const args = argv.slice(2);
    const { rest } = parseFlags(args, new Set(["--label"]), new Set());
    const name = rest[0];
    if (!name) fail("volume name is required");
    const existing = resolveVolume(name);
    const labels = existing?.Labels ?? {};
    for (let index = 0; index < args.length; index += 1) {
      let label;
      if (args[index] === "--label") label = args[index + 1];
      else if (args[index].startsWith("--label=")) label = args[index].slice(8);
      if (label === undefined) continue;
      const [key, ...value] = label.split("=");
      labels[key] = value.join("=");
    }
    saveVolume(name, labels);
    process.stdout.write(`${name}\n`);
    process.exit(0);
  }
  if (sub === "rm") {
    const { booleans, rest } = parseFlags(argv.slice(2), new Set(), new Set(["-f", "--force"]));
    const name = rest[0];
    const exists = existsSync(join(volumesDir, `${name}.json`));
    if (!exists && !booleans.has("-f") && !booleans.has("--force")) {
      fail(`Error response from daemon: no such volume: ${name}`);
    }
    rmSync(join(volumesDir, name), { recursive: true, force: true });
    rmSync(join(volumesDir, `${name}.json`), { force: true });
    process.stdout.write(`${name}\n`);
    process.exit(0);
  }
  if (sub === "inspect") {
    const name = argv.at(-1);
    const volume = resolveVolume(name);
    if (!volume) fail(`Error: No such volume: ${name}`);
    process.stdout.write(`${JSON.stringify(volume)}\n`);
    process.exit(0);
  }
  fail(`unsupported volume command: ${sub}`);
}

function createContainer(args) {
  const valueFlags = new Set([
    "--name",
    "--label",
    "--user",
    "--tmpfs",
    "--network",
    "--cap-drop",
    "--security-opt",
    "--pids-limit",
    "--workdir",
    "--mount",
    "--entrypoint",
  ]);
  const { values, booleans, rest } = parseFlags(args, valueFlags, new Set(["--read-only"]));
  const image = rest[0];
  if (!image) fail("image is required");
  const commandArgs = rest.slice(1);
  if (booleans.has("--read-only") === false) fail("fake docker requires --read-only");
  if (!values.get("--user") || values.get("--user").startsWith("0:")) {
    fail("fake docker requires a non-root --user");
  }
  if (values.get("--network") !== "none") fail("fake docker requires --network none");
  if (values.get("--cap-drop") !== "ALL") fail("fake docker requires --cap-drop ALL");
  if (values.get("--security-opt") !== "no-new-privileges") {
    fail("fake docker requires no-new-privileges");
  }
  if (!values.get("--pids-limit")) fail("fake docker requires --pids-limit");
  const mount = values.get("--mount") ?? "";
  const mountMatch = /^type=volume,source=([^,]+),target=\/workspace$/.exec(mount);
  if (!mountMatch) fail("fake docker only accepts a volume at /workspace");
  const volumeName = mountMatch[1];
  const name = values.get("--name");
  if (!name) fail("--name is required");
  if (findContainer(name)) fail(`Conflict. The container name "/${name}" is already in use`);
  if (!resolveVolume(volumeName)) saveVolume(volumeName, {});
  const id = randomBytes(32).toString("hex");
  const labels = {};
  for (const entry of args) {
    if (entry.startsWith("--label=")) {
      const [key, ...value] = entry.slice(8).split("=");
      labels[key] = value.join("=");
    }
  }
  // `--label` is a value flag, so re-read the raw argv for repeated labels.
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--label") {
      const [key, ...value] = (args[index + 1] ?? "").split("=");
      labels[key] = value.join("=");
    }
  }
  const container = {
    id,
    name,
    image,
    labels,
    user: values.get("--user"),
    network: values.get("--network"),
    pidsLimit: Number(values.get("--pids-limit")),
    readOnly: true,
    command: commandArgs,
    running: false,
    exitCode: null,
    mounts: [{ Type: "volume", Name: volumeName, Destination: "/workspace" }],
  };
  saveContainer(container);
  process.stdout.write(`${id}\n`);
}

function startContainer(id) {
  const found = findContainer(id);
  if (!found) fail(`Error response from daemon: No such container: ${id}`);
  if (!found.container.running) {
    found.container.running = true;
    found.container.exitCode = null;
    saveContainer(found.container);
  }
  process.stdout.write(`${found.container.name}\n`);
}

function stopContainer(id) {
  const found = findContainer(id);
  if (!found) fail(`Error response from daemon: No such container: ${id}`);
  if (found.container.running) {
    found.container.running = false;
    found.container.exitCode = 0;
    saveContainer(found.container);
  }
  process.stdout.write(`${found.container.name}\n`);
}

function removeContainer(id, force) {
  const found = findContainer(id);
  if (!found) {
    if (force) process.exit(0);
    fail(`Error response from daemon: No such container: ${id}`);
  }
  rmSync(found.path, { force: true });
  rmSync(join(namesDir, found.container.name), { force: true });
  rmSync(join(procsDir, found.container.id), { recursive: true, force: true });
  process.stdout.write(`${found.container.name}\n`);
}

function inspectContainer(id) {
  const found = findContainer(id);
  if (!found) fail(`Error: No such object: ${id}`);
  const container = found.container;
  process.stdout.write(
    `${JSON.stringify({
      Id: container.id,
      Name: `/${container.name}`,
      Config: {
        Labels: container.labels,
        Image: container.image,
        User: container.user,
      },
      State: {
        Status: container.running ? "running" : "exited",
        Running: container.running,
        ExitCode: container.exitCode,
      },
      Mounts: container.mounts,
    })}\n`,
  );
}

async function execContainer(args) {
  const valueFlags = new Set(["--workdir", "--user", "-e", "--env"]);
  const { values, booleans, rest } = parseFlags(
    args,
    valueFlags,
    new Set(["-i", "--interactive", "-t", "--tty"]),
  );
  const id = rest[0];
  const commandArgs = rest.slice(1);
  if (!id || commandArgs.length === 0) fail("docker exec requires a container and a command");
  const found = findContainer(id);
  if (!found) fail(`Error response from daemon: No such container: ${id}`);
  const container = found.container;
  if (!container.running) fail(`Error response from daemon: container ${id} is not running`);
  if (container.readOnly !== true) fail("fake docker expected a read-only container");
  const mount = container.mounts.find((entry) => entry.Destination === "/workspace");
  if (!mount) fail("container has no /workspace mount");
  const volumeRoot = join(volumesDir, mount.Name);
  const mapWorkdir = (workdir) => {
    if (!workdir) return volumeRoot;
    if (workdir === "/workspace") return volumeRoot;
    if (workdir.startsWith("/workspace/")) {
      return join(volumeRoot, workdir.slice("/workspace/".length));
    }
    if (workdir.startsWith("/")) fail(`fake docker only supports /workspace paths: ${workdir}`);
    return join(volumeRoot, workdir);
  };
  const cwd = mapWorkdir(values.get("--workdir"));
  mkdirSync(cwd, { recursive: true });

  const script = commandArgs[0] === "/bin/sh" && commandArgs[1] === "-c" ? commandArgs[2] : "";
  if (script.includes("/proc/[0-9]*")) {
    const lines = listProcesses(container.id).map((entry) => `${entry.pid}\t${entry.command}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }
  if (script.includes("kill -0 ")) {
    const pid = Number(commandArgs[4]);
    try {
      const entries = listProcesses(container.id);
      if (!entries.some((entry) => entry.pid === pid)) return 1;
      process.kill(pid, 0);
      return 0;
    } catch {
      return 1;
    }
  }
  if (script.includes("kill -s ")) {
    const signal = commandArgs[4];
    const pid = Number(commandArgs[5]);
    const entries = listProcesses(container.id);
    if (!entries.some((entry) => entry.pid === pid)) return 1;
    try {
      process.kill(pid, signal.startsWith("SIG") ? signal : `SIG${signal}`);
      return 0;
    } catch {
      return 1;
    }
  }

  const stdin = booleans.has("-i") || booleans.has("--interactive") ? await readStdin() : null;
  const describe = () => {
    if (commandArgs[0] === "/bin/sh" && commandArgs[1] === "-c") {
      if (script.includes("exec /bin/sh -c")) return commandArgs[6] ?? script;
      return commandArgs.slice(2).join(" ");
    }
    return commandArgs.join(" ");
  };
  const child = spawn(commandArgs[0], commandArgs.slice(1), {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: volumeRoot,
      TMPDIR: join(volumeRoot, ".tmp"),
      LANG: process.env.LANG ?? "en_US.UTF-8",
      LC_ALL: process.env.LC_ALL ?? process.env.LANG ?? "en_US.UTF-8",
      TERM: "dumb",
      SHELL: "/bin/sh",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const processFile = join(procsFor(container.id), `${child.pid}.json`);
  writeJson(processFile, { pid: child.pid, command: describe() });
  if (stdin !== null) child.stdin.end(stdin);
  else child.stdin.end();
  child.stdout.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const code = await new Promise((resolve) => {
    child.on("error", () => resolve(1));
    child.on("close", (value) => resolve(value ?? 1));
  });
  rmSync(processFile, { force: true });
  return code;
}

if (command === "run") {
  const valueFlags = new Set([
    "--user",
    "--tmpfs",
    "--network",
    "--cap-drop",
    "--cap-add",
    "--security-opt",
    "--pids-limit",
    "--mount",
    "--entrypoint",
  ]);
  const { values, booleans, rest } = parseFlags(
    argv.slice(1),
    valueFlags,
    new Set(["--rm", "--read-only"]),
  );
  if (!booleans.has("--rm") || !booleans.has("--read-only")) fail("invalid init container");
  if (values.get("--user") !== "0:0") fail("invalid init user");
  if (values.get("--network") !== "none") fail("init container requires --network none");
  const rawArgs = argv.slice(1);
  const capAdds = rawArgs.flatMap((arg, index) =>
    arg === "--cap-add" ? [rawArgs[index + 1]] : [],
  );
  if (
    values.get("--cap-drop") !== "ALL" ||
    !capAdds.includes("CHOWN") ||
    !capAdds.includes("DAC_OVERRIDE") ||
    values.get("--security-opt") !== "no-new-privileges"
  )
    fail("invalid init capabilities");
  const mount = /^type=volume,source=([^,]+),target=\/workspace$/.exec(values.get("--mount") ?? "");
  if (!mount) fail("invalid init mount");
  const volume = resolveVolume(mount[1]);
  if (!volume) fail("init container requires a volume");
  const [image, scriptFlag, script, shellName, owner] = rest;
  if (
    values.get("--entrypoint") !== "/bin/sh" ||
    scriptFlag !== "-ec" ||
    shellName !== "sh" ||
    !script.includes("/workspace/.sprout-volume")
  )
    fail("init container must initialize /workspace ownership");
  if (!/@sha256:[0-9a-f]{64}$/.test(image ?? "")) fail("invalid init image");
  if (!/^[1-9][0-9]*:[1-9][0-9]*$/.test(owner ?? "")) fail("invalid init owner");
  writeJson(join(volumesDir, `${mount[1]}.json`), { ...volume, Owner: owner });
  process.exit(0);
}

const containerSub = command === "container" ? argv[1] : null;
const effective = containerSub ? argv.slice(2) : argv.slice(1);

if (command === "create" || containerSub === "create") {
  createContainer(effective);
  process.exit(0);
}
if (command === "start" || containerSub === "start") {
  startContainer(effective[0]);
  if (process.env.SPROUT_FAKE_DOCKER_START_REPORT_FAILURE === "1") {
    fail("Error response from daemon: simulated start failure after start");
  }
  process.exit(0);
}
if (command === "stop" || containerSub === "stop") {
  const { rest } = parseFlags(effective, new Set(["-t", "--time"]), new Set());
  stopContainer(rest[0]);
  process.exit(0);
}
if (command === "rm" || containerSub === "rm") {
  const { booleans, rest } = parseFlags(effective, new Set(), new Set(["-f", "--force"]));
  removeContainer(rest[0], booleans.has("-f") || booleans.has("--force"));
  process.exit(0);
}
if (command === "inspect" || containerSub === "inspect") {
  const target = effective.filter((value) => !value.startsWith("--")).at(-1);
  inspectContainer(target);
  process.exit(0);
}
if (command === "exec" || containerSub === "exec") {
  process.exit(await execContainer(effective));
}
if (command === "top" || containerSub === "top") {
  const found = findContainer(effective[0]);
  if (!found) fail(`Error: No such container: ${effective[0]}`);
  const lines = listProcesses(found.container.id).map(
    (entry) => `root ${entry.pid} 0 0 00:00 ? 00:00:00 ${entry.command}`,
  );
  process.stdout.write(`UID PID PPID C STIME TTY TIME CMD\n${lines.join("\n")}\n`);
  process.exit(0);
}
if (command === "ps") {
  const filters = [];
  for (let index = 0; index < effective.length; index += 1) {
    if (effective[index] === "--filter") {
      const filter = effective[index + 1] ?? "";
      if (filter.startsWith("label=")) filters.push(filter.slice("label=".length));
    }
  }
  const names = listContainers()
    .filter((container) =>
      filters.every((filter) => {
        const [key, value] = filter.split("=");
        return value === undefined
          ? Object.hasOwn(container.labels, key)
          : container.labels[key] === value;
      }),
    )
    .map((container) => container.name);
  process.stdout.write(`${names.join("\n")}\n`);
  process.exit(0);
}

fail(`fake docker: unsupported command: ${argv.join(" ")}`);
