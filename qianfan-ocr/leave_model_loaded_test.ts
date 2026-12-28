// extract's leaveModelLoadedSeconds, through the real extract, extractBatch
// and stop methods and the real helper code: the fake uv runs the stub
// helper (the helper with a stand-in for the model), which starts a real
// model process. No torch and no model are needed.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261023.61";
import {
  type FakeUv,
  fakeUvCalls,
  makeFakeUv,
} from "./testdata/fake_uv_shim.ts";
import { behavior } from "./qianfan_ocr.ts";

type MethodName = keyof typeof behavior.methods;

const decoder = new TextDecoder();
const STUB =
  new URL("./testdata/stub_helper/qianfan_ocr.py", import.meta.url).pathname;
const DRIVER =
  new URL("./testdata/extract_driver.ts", import.meta.url).pathname;

interface Fixture {
  fake: FakeUv;
  repoDir: string;
  cache: string;
  lock: string;
  holder: string;
  socket: string;
  loads: string;
}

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
    await sleep(0.1);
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

/** Whether nothing holds the flock on lock, asked of another process. */
async function lockIsFree(lock: string): Promise<boolean> {
  const { code } = await new Deno.Command("python3", {
    args: [
      "-c",
      "import fcntl, sys\nf = open(sys.argv[1], 'a')\n" +
      "try:\n    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)\n" +
      "except BlockingIOError:\n    sys.exit(1)",
      lock,
    ],
  }).output();
  return code === 0;
}

/** How many times the model was loaded, by any process. */
async function loads(f: Fixture): Promise<number> {
  try {
    return (await Deno.readTextFile(f.loads)).trim().split("\n").length;
  } catch {
    return 0;
  }
}

/** The pid of the model process, from holder.json. */
async function modelPid(f: Fixture): Promise<number> {
  const holder = JSON.parse(await Deno.readTextFile(f.holder));
  assertEquals(holder.command, "serve");
  return holder.pid;
}

function context(f: Fixture, method: MethodName, repoDir = f.repoDir) {
  const test = createModelTestContext({
    globalArgs: { uvPath: f.fake.uvPath },
    methodName: method,
    repoDir,
  });
  return {
    test,
    context: {
      ...test.context,
      extensionFile: (path: string) => `/ext/qianfan-ocr/${path}`,
    },
  };
}

async function call(
  f: Fixture,
  method: MethodName,
  args: Record<string, unknown>,
) {
  const { test, context: c } = context(f, method);
  // deno-lint-ignore no-explicit-any
  await (behavior.methods[method].execute as any)(args, c);
  return test.getWrittenResources();
}

/** Run a method expecting it to fail; the error and what it wrote. */
async function callFailing(
  f: Fixture,
  method: MethodName,
  args: Record<string, unknown>,
) {
  const { test, context: c } = context(f, method);
  const error = await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (behavior.methods[method].execute as any)(args, c)
  );
  return { error: error as Error, written: test.getWrittenResources() };
}

const extract = async (f: Fixture, args: Record<string, unknown> = {}) =>
  (await call(f, "extract", {
    imagePath: "scans/a.png",
    prompt: "Read it",
    ...args,
  }))[0].data;

/**
 * A cache directory of the test's own, short enough for the socket's path,
 * and a fake uv that runs the stub helper. Whatever model process the test
 * left is stopped at the end.
 */
async function withModel(
  body: (f: Fixture) => Promise<void>,
  controls: Record<string, string> = {},
) {
  const cache = await Deno.makeTempDir({ dir: "/tmp", prefix: "qo-" });
  const before = Deno.env.get("XDG_CACHE_HOME");
  Deno.env.set("XDG_CACHE_HOME", cache);
  const fake = await makeFakeUv({
    FAKE_UV_RUN: "helper",
    FAKE_UV_HELPER: STUB,
    STUB_LOADS: `${cache}/loads`,
    ...controls,
  });
  const repoDir = `${fake.dir}/repo`;
  await Deno.mkdir(`${repoDir}/scans`, { recursive: true });
  await Deno.writeFile(`${repoDir}/scans/a.png`, new Uint8Array([1]));
  const f = {
    fake,
    repoDir,
    cache,
    lock: `${cache}/qianfan-ocr/model.lock`,
    holder: `${cache}/qianfan-ocr/holder.json`,
    socket: `${cache}/qianfan-ocr/model.sock`,
    loads: `${cache}/loads`,
  };
  try {
    await body(f);
  } finally {
    await call(f, "stop", {}).catch(() => {});
    if (before === undefined) Deno.env.delete("XDG_CACHE_HOME");
    else Deno.env.set("XDG_CACHE_HOME", before);
    await Deno.remove(fake.dir, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
}

Deno.test("a second extract inside the idle period uses the model in memory and loads nothing", async () => {
  await withModel(async (f) => {
    const first = await extract(f, { leaveModelLoadedSeconds: 30 });
    assertEquals(first.modelInMemory, false);
    assertEquals(first.parsed, { text: "a" });

    const second = await extract(f, { leaveModelLoadedSeconds: 30 });
    assertEquals(second.modelInMemory, true);
    assertEquals(second.loadMs, 0);
    assertEquals(second.parsed, { text: "a" });

    assertEquals(await loads(f), 1);
    assert(await running(await modelPid(f)));
  });
});

Deno.test("two separate processes in different repositories share one model in memory", async () => {
  await withModel(async (f) => {
    const other = `${f.fake.dir}/other-repo`;
    await Deno.mkdir(`${other}/scans`, { recursive: true });
    await Deno.writeFile(`${other}/scans/b.png`, new Uint8Array([1]));

    // Each run is a Deno process that has exited before the next starts.
    const run = async (repoDir: string, imagePath: string) => {
      const { code, stdout, stderr } = await new Deno.Command(
        Deno.execPath(),
        {
          args: [
            "run",
            "--quiet",
            "--allow-all",
            "--no-config",
            DRIVER,
            f.fake.uvPath,
            repoDir,
            JSON.stringify({
              imagePath,
              prompt: "Read it",
              leaveModelLoadedSeconds: 30,
            }),
          ],
        },
      ).output();
      assertEquals(code, 0, decoder.decode(stderr));
      return JSON.parse(decoder.decode(stdout))[0].data;
    };

    const first = await run(f.repoDir, "scans/a.png");
    assertEquals(first.modelInMemory, false);
    const second = await run(other, "scans/b.png");
    assertEquals(second.modelInMemory, true);
    assertEquals(second.loadMs, 0);
    assertEquals(second.parsed, { text: "b" });

    assertEquals(await loads(f), 1);
    assert(await running(await modelPid(f)));
  });
});

Deno.test("the model process is gone once the idle period passes with no read", async () => {
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 2 });
    const pid = await modelPid(f);
    assert(await running(pid), "the model did not outlive the run");
    assertEquals(await lockIsFree(f.lock), false);

    assert(
      await waitFor(async () => !await running(pid), 5),
      "the model process outlived its idle period",
    );
    assert(await lockIsFree(f.lock));
    assertEquals(await exists(f.holder), false);
    assertEquals(await exists(f.socket), false);
  });
});

Deno.test("without leaveModelLoadedSeconds, or with 0, nothing outlives the run", async () => {
  await withModel(async (f) => {
    for (const args of [{}, { leaveModelLoadedSeconds: 0 }]) {
      const record = await extract(f, args);
      assertEquals(record.modelInMemory, false);
      assert(await lockIsFree(f.lock));
      assertEquals(await exists(f.holder), false);
      assertEquals(await exists(f.socket), false);
    }
    assertEquals(await loads(f), 2);
    for (const call of await fakeUvCalls(f.fake)) {
      assertEquals(
        call.argv.filter((a) => a.startsWith("--leave-model-loaded")),
        [],
      );
    }
  });
});

Deno.test("stop removes a model in memory at once", async () => {
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 600 });
    const pid = await modelPid(f);
    assert(await running(pid));

    const [stop] = await call(f, "stop", {});
    assertEquals(stop.data.found, "running");
    assertEquals(stop.data.stopped, true);
    // deno-lint-ignore no-explicit-any
    assertEquals((stop.data as any).holder.pid, pid);
    assertEquals(await running(pid), false);
    assert(await lockIsFree(f.lock));

    // The next run loads the model again.
    assertEquals((await extract(f)).modelInMemory, false);
  });
});

Deno.test("a later run with a larger value, or none, uses the model and leaves the idle period as it was set", async () => {
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 4 });
    const pid = await modelPid(f);
    await sleep(2);
    const larger = await extract(f, { leaveModelLoadedSeconds: 600 });
    const none = await extract(f);
    const lastRead = Date.now();
    assertEquals(larger.modelInMemory, true);
    assertEquals(none.modelInMemory, true);

    // Past the first read's 4s: each read started the idle period again.
    await sleep(3);
    assert(await running(pid), "a read did not restart the idle period");
    // But the period is still 4s, not 600s.
    assert(
      await waitFor(async () => !await running(pid), 4),
      "a later run made the idle period longer",
    );
    assert(
      Date.now() - lastRead >= 3900,
      "the model went before 4s had passed",
    );
  });
});

Deno.test("a later run with a smaller value does not shorten the idle period", async () => {
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 4 });
    const pid = await modelPid(f);
    const smaller = await extract(f, { leaveModelLoadedSeconds: 1 });
    assertEquals(smaller.modelInMemory, true);
    await sleep(2.5);
    assert(await running(pid), "a later run made the idle period shorter");
  });
});

Deno.test("extractBatch is deprecated and refuses to run beside a model in memory", async () => {
  assertStringIncludes(
    behavior.methods.extractBatch.description,
    "Deprecated",
  );
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 30 });
    const pid = await modelPid(f);

    const started = Date.now();
    const { error, written } = await callFailing(f, "extractBatch", {
      items: [{ imagePath: "scans/a.png", prompt: "Read it" }],
    });
    assert(Date.now() - started < 5000, "extractBatch waited for the model");
    assertStringIncludes(error.message, "a model is in memory");
    assertStringIncludes(error.message, "stop");
    assertEquals(written, []);
    assertEquals(await loads(f), 1);

    // The model is still there, and still answers.
    assert(await running(pid));
    assertEquals((await extract(f)).modelInMemory, true);
  });
});

Deno.test("extract for a different revision fails and leaves the model in memory", async () => {
  await withModel(async (f) => {
    await extract(f, { leaveModelLoadedSeconds: 30 });
    const pid = await modelPid(f);

    const { error, written } = await callFailing(f, "extract", {
      imagePath: "scans/a.png",
      prompt: "Read it",
      revision: "other",
    });
    assertStringIncludes(error.message, "this run asked for");
    assertStringIncludes(error.message, "@other");
    assertStringIncludes(error.message, "stop");
    assertEquals(written, []);

    assertEquals(await loads(f), 1);
    assert(await running(pid));
    assertEquals((await extract(f)).modelInMemory, true);
  });
});
