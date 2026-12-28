// End-to-end tests of extract's leaveModelLoadedSeconds with the real model,
// the real uv and real swamp processes. Not part of the default test run:
// name the file to run it, from qianfan-ocr/:
//
//   ~/.swamp/deno/deno test --no-config --allow-all e2e/leave_model_loaded_e2e.ts
//
// It needs swamp and uv on PATH, about 10GB of free memory and some minutes.
// It loads the model on this machine and uses the machine's own model lock
// (~/.cache/qianfan-ocr) and Hugging Face cache, so it refuses to start
// while another run holds the lock, and it stops only the model process it
// started. It makes two scratch swamp repositories, which swamp adds to the
// workspaces list; it takes them off the list again and removes them.
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";

const decoder = new TextDecoder();
const EXTENSION = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SAMPLE = `${EXTENSION}/testdata/sample.png`;
const CACHE = `${
  Deno.env.get("XDG_CACHE_HOME") || `${Deno.env.get("HOME")}/.cache`
}/qianfan-ocr`;
const LOCK = `${CACHE}/model.lock`;
const HOLDER = `${CACHE}/holder.json`;
const SOCKET = `${CACHE}/model.sock`;

const sleep = (seconds: number) =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

async function waitFor(
  condition: () => Promise<boolean>,
  seconds: number,
): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(0.5);
  }
  return await condition();
}

/** Whether pid is a running process (a zombie is not). */
async function running(pid: number): Promise<boolean> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-o", "stat=", "-p", String(pid)],
    stdout: "piped",
    stderr: "null",
  }).output();
  const state = decoder.decode(stdout).trim();
  return state !== "" && !state.startsWith("Z");
}

/** Whether nothing holds the flock on the model lock. */
async function lockIsFree(): Promise<boolean> {
  if (!await exists(LOCK)) return true;
  const { code } = await new Deno.Command("python3", {
    args: [
      "-c",
      "import fcntl, sys\nf = open(sys.argv[1], 'a')\n" +
      "try:\n    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)\n" +
      "except BlockingIOError:\n    sys.exit(1)",
      LOCK,
    ],
  }).output();
  return code === 0;
}

/** The model process holder.json names, or null. */
async function modelProcess(): Promise<number | null> {
  try {
    const holder = JSON.parse(await Deno.readTextFile(HOLDER));
    return holder.command === "serve" ? holder.pid : null;
  } catch {
    return null;
  }
}

/** Run swamp in repo, as its own process; its --json output. */
async function swamp(repo: string, ...args: string[]) {
  const { code, stdout, stderr } = await new Deno.Command("swamp", {
    args: [...args, "--json"],
    cwd: repo,
    stdin: "null",
  }).output();
  assertEquals(
    code,
    0,
    `swamp ${args.join(" ")} failed:\n${decoder.decode(stderr)}\n${
      decoder.decode(stdout)
    }`,
  );
  return JSON.parse(decoder.decode(stdout));
}

/** The latest record of that name the repo's ocr behavior wrote. */
async function record(repo: string, name: string) {
  return await swamp(
    repo,
    "data",
    "query",
    `modelName == "ocr" && name == "${name}"`,
    "--select",
    "content",
    "--single",
  );
}

const extract = (repo: string, leaveModelLoadedSeconds: number) =>
  swamp(
    repo,
    "behavior",
    "run",
    "ocr",
    "extract",
    "--input",
    `imagePath=${SAMPLE}`,
    "--input",
    "prompt=Transcribe all the text in this image.",
    "--input",
    `leaveModelLoadedSeconds=${leaveModelLoadedSeconds}`,
  );

Deno.test("separate swamp runs in two repositories share one load of the real model, and it is released", async () => {
  assert(
    await lockIsFree(),
    `the model lock ${LOCK} is held: another qianfan-ocr run is using the model on this machine. Wait for it, then run this again`,
  );
  const tmp = await Deno.makeTempDir({ prefix: "qianfan-ocr-e2e-" });
  const tag = `${Deno.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const names = [`qianfan-ocr-e2e-a-${tag}`, `qianfan-ocr-e2e-b-${tag}`];
  const [a, b] = names.map((name) => `${tmp}/${name}`);
  /** The model processes this test started. */
  const started: number[] = [];
  try {
    for (const repo of [a, b]) {
      await Deno.mkdir(repo);
      await swamp(repo, "repo", "init", ".", "--tool", "none", "--no-vault");
      await swamp(repo, "extension", "source", "add", EXTENSION);
      await swamp(repo, "behavior", "create", "@zts/qianfan-ocr", "ocr");
    }
    await swamp(a, "behavior", "run", "ocr", "install");

    // (a) Repository A loads the model and leaves it in memory.
    await extract(a, 120);
    const first = await record(a, "ocr-sample");
    assertEquals(first.modelInMemory, false);
    assert(first.loadMs > 0, "the first run did not load the model");
    assert(first.rawOutput.length > 0);
    const pid = await modelProcess();
    assert(pid !== null, "no model process is recorded in holder.json");
    started.push(pid);
    assert(await running(pid), "the model did not outlive the swamp run");

    // (b) A swamp process in repository B uses it: conditions 1 and 2.
    await extract(b, 120);
    const second = await record(b, "ocr-sample");
    assertEquals(second.modelInMemory, true);
    assertEquals(second.loadMs, 0);
    assert(second.rawOutput.length > 0, "the model in memory read nothing");
    assertEquals(await modelProcess(), pid);

    // (c) stop, from repository B, removes it at once: condition 5.
    await swamp(b, "behavior", "run", "ocr", "stop");
    const stop = await record(b, "stop");
    assertEquals(stop.found, "running");
    assertEquals(stop.stopped, true);
    assertEquals(stop.holder.pid, pid);
    assertEquals(await running(pid), false);
    assert(await lockIsFree(), "the model lock is still held after stop");

    // (d) Left alone, it goes when the idle period ends: condition 3.
    await extract(a, 20);
    const third = await record(a, "ocr-sample");
    assertEquals(third.modelInMemory, false);
    const idle = await modelProcess();
    assert(idle !== null && idle !== pid);
    started.push(idle);
    assert(await running(idle), "the model did not outlive the swamp run");
    assert(
      await waitFor(async () => !await running(idle), 35),
      "the model process outlived its idle period of 20s",
    );
    assert(await lockIsFree(), "the model lock is still held");
    assertEquals(await exists(HOLDER), false);
    assertEquals(await exists(SOCKET), false);
  } finally {
    // Stop the model only if it is one this test started.
    const left = await modelProcess();
    if (left !== null && started.includes(left) && await running(left)) {
      await swamp(a, "behavior", "run", "ocr", "stop").catch(() => {});
    }
    for (const name of names) {
      await new Deno.Command("swamp", {
        args: ["workspace", "remove", name],
        stdout: "null",
        stderr: "null",
      }).output().catch(() => {});
    }
    await Deno.remove(tmp, { recursive: true });
  }
});
