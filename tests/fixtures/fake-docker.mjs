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
const tmpDir = join(state, "tmp");
const imageRootDir = join(state, "image-root");
for (const dir of [containersDir, volumesDir, namesDir, procsDir, tmpDir, imageRootDir]) {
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

function saveVolume(name, labels, extra = {}) {
  mkdirSync(join(volumesDir, name), { recursive: true });
  writeJson(join(volumesDir, `${name}.json`), {
    Name: name,
    Driver: "local",
    Labels: labels ?? {},
    Mountpoint: join(volumesDir, name),
    ...extra,
  });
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

function killContainerProcesses(containerId) {
  const dir = procsFor(containerId);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const entry = readJson(join(dir, name));
    if (!entry) continue;
    try {
      process.kill(entry.pid, "SIGTERM");
    } catch {}
    rmSync(join(dir, name), { force: true });
  }
}

function parseFlags(args, valueFlags, booleanFlags) {
  const values = new Map();
  const allValues = new Map();
  const booleans = new Set();
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (booleanFlags.has(arg)) {
      booleans.add(arg);
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = args[index + 1] ?? "";
      values.set(arg, value);
      const collected = allValues.get(arg);
      if (collected) collected.push(value);
      else allValues.set(arg, [value]);
      index += 1;
      continue;
    }
    break;
  }
  return { values, allValues, booleans, rest: args.slice(index) };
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
  if (process.env.SPROUT_FAKE_DOCKER_MISSING_IMAGE === "1") {
    fail(`Error response from daemon: No such image: ${image}`);
  }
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
    const rest = [];
    const labelValues = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === "--label") {
        labelValues.push(args[index + 1] ?? "");
        index += 1;
      } else if (arg.startsWith("--label=")) {
        labelValues.push(arg.slice(8));
      } else {
        rest.push(arg);
      }
    }
    const name = rest[0];
    if (!name) fail("volume name is required");
    const existing = resolveVolume(name);
    const labels = { ...existing?.Labels };
    for (const label of labelValues) {
      const [key, ...value] = label.split("=");
      labels[key] = value.join("=");
    }
    saveVolume(name, labels, existing?.Owner ? { Owner: existing.Owner } : {});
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
  const { values, allValues, booleans, rest } = parseFlags(
    args,
    valueFlags,
    new Set(["--read-only"]),
  );
  const image = rest[0];
  if (!image) fail("image is required");
  const commandArgs = rest.slice(1);
  if (booleans.has("--read-only") === false) fail("fake docker requires --read-only");
  if (!values.get("--user") || values.get("--user").startsWith("0:")) {
    fail("fake docker requires a non-root --user");
  }
  if (!["none", "bridge"].includes(values.get("--network"))) {
    fail("fake docker requires --network none or bridge");
  }
  if (values.get("--cap-drop") !== "ALL") fail("fake docker requires --cap-drop ALL");
  if (values.get("--security-opt") !== "no-new-privileges") {
    fail("fake docker requires no-new-privileges");
  }
  if (!values.get("--pids-limit")) fail("fake docker requires --pids-limit");
  const mounts = allValues.get("--mount") ?? [];
  const workspaceMatches = mounts
    .map((entry) =>
      /^type=volume,source=([A-Za-z0-9][A-Za-z0-9_.-]*),target=\/workspace$/.exec(entry),
    )
    .filter(Boolean);
  if (workspaceMatches.length !== 1) fail("fake docker requires one volume mount at /workspace");
  const volumeName = workspaceMatches[0][1];
  const browserMounts = mounts.filter((entry) => entry !== workspaceMatches[0][0]);
  if (browserMounts.length > 1) fail("fake docker accepts at most one browser volume mount");
  let browserVolume = null;
  if (browserMounts.length === 1) {
    const match =
      /^type=volume,source=([A-Za-z0-9][A-Za-z0-9_.-]*),target=\/opt\/sprout-browser,readonly(?:=true)?$/.exec(
        browserMounts[0],
      );
    if (!match) fail("fake docker only accepts a read-only volume at /opt/sprout-browser");
    browserVolume = match[1];
    if (browserVolume === volumeName) fail("browser volume must differ from workspace volume");
  }
  const name = values.get("--name");
  if (!name) fail("--name is required");
  if (findContainer(name)) fail(`Conflict. The container name "/${name}" is already in use`);
  if (!resolveVolume(volumeName)) saveVolume(volumeName, {});
  if (browserVolume && !resolveVolume(browserVolume)) saveVolume(browserVolume, {});
  const id = randomBytes(32).toString("hex");
  const labels = {};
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
    mounts: [
      { Type: "volume", Name: volumeName, Destination: "/workspace", RW: true },
      ...(browserVolume
        ? [
            {
              Type: "volume",
              Name: browserVolume,
              Destination: "/opt/sprout-browser",
              RW: false,
            },
          ]
        : []),
    ],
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
    killContainerProcesses(found.container.id);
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
  killContainerProcesses(found.container.id);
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

function mountPathFor(container, containerPath) {
  if (containerPath === "/workspace" || containerPath.startsWith("/workspace/")) {
    const workspace = container.mounts.find((entry) => entry.Destination === "/workspace");
    if (!workspace) fail("container has no /workspace mount");
    const root = join(volumesDir, workspace.Name);
    return containerPath === "/workspace"
      ? root
      : join(root, containerPath.slice("/workspace/".length));
  }
  if (containerPath === "/opt/sprout-browser" || containerPath.startsWith("/opt/sprout-browser/")) {
    const browser = container.mounts.find((entry) => entry.Destination === "/opt/sprout-browser");
    const root = browser ? join(volumesDir, browser.Name) : imageRootDir;
    return containerPath === "/opt/sprout-browser"
      ? root
      : join(root, containerPath.slice("/opt/sprout-browser/".length));
  }
  if (containerPath === "/tmp" || containerPath.startsWith("/tmp/")) {
    const root = join(tmpDir, container.id);
    return containerPath === "/tmp" ? root : join(root, containerPath.slice("/tmp/".length));
  }
  return containerPath;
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
  const mapPath = (value) => mountPathFor(container, value);
  const workspace = container.mounts.find((entry) => entry.Destination === "/workspace");
  if (!workspace) fail("container has no /workspace mount");
  const volumeRoot = join(volumesDir, workspace.Name);
  const workdir = values.get("--workdir");
  const cwd = workdir ? mapPath(workdir) : volumeRoot;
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

  const mappedArgs = commandArgs.map(mapPath);
  const interactive = booleans.has("-i") || booleans.has("--interactive");
  const describe = () => {
    if (commandArgs[0] === "/bin/sh" && commandArgs[1] === "-c") {
      if (script.includes("exec /bin/sh -c")) return commandArgs[6] ?? script;
      return commandArgs.slice(2).join(" ");
    }
    return commandArgs.join(" ");
  };
  const child = spawn(mappedArgs[0], mappedArgs.slice(1), {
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
  if (interactive) {
    process.stdin.on("data", (chunk) => {
      try {
        child.stdin.write(chunk);
      } catch {}
    });
    process.stdin.on("end", () => child.stdin.end());
    process.stdin.on("error", () => child.stdin.end());
    process.stdin.resume();
  } else {
    child.stdin.end();
  }
  child.stdin.on("error", () => undefined);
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
  const { values, allValues, booleans, rest } = parseFlags(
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
  const mounts = allValues.get("--mount") ?? [];
  if (mounts.length !== 1) fail("invalid init mounts");
  const mount = /^type=volume,source=([A-Za-z0-9][A-Za-z0-9_.-]*),target=\/workspace$/.exec(
    mounts[0],
  );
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
