import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261023.61";
import { contentHash } from "./inbound.ts";
import { DOCUMENT_TYPES } from "./filing.ts";
import {
  behavior,
  DEFAULT_PROMPT,
  normaliseDocumentType,
  toDetails,
} from "./scanner.ts";

const SAMPLE = await Deno.readFile(
  new URL("./testdata/sample-letter.pdf", import.meta.url),
);
const HASH = await contentHash(SAMPLE);
const SHORT = HASH.slice(0, 16);

const PARSED = {
  sender: "Fenwick Valley Water",
  date: "14 October 2026",
  recipient: "Ms Ada Example",
  recipient_address: "12 Heron Lane, Little Sedgeworth, MB4 7LP",
  document_type: "Statement",
  reference_numbers: { "Account number": "7731 0042 19" },
  other_details: { "Amount due": "GBP 184.62" },
};

interface RunModelCall {
  definition?: string;
  method: string;
  arguments?: Record<string, unknown>;
}

interface Stored {
  modelName: string;
  name: string;
  version: number;
  attributes: Record<string, unknown>;
}

type Outcome = "ok" | "error" | "stopped";

/**
 * A fake @zts/qianfan-ocr extract. Each call reads one image and writes its
 * record as qianfan names it (ocr-<name>). Names end in -page for a
 * whole-page read, so answers can differ between the two reads. The fake
 * keeps whether a model is in memory, as the real one does, and counts loads.
 */
function fakeQianfan(options: {
  /** The parsed answer for an image; null for an answer with no JSON. */
  answer?: (name: string) => Record<string, unknown> | null;
  /** Each image's outcome, by name; default ok. */
  outcome?: (name: string) => Outcome;
  /** Every call fails before it reaches the model, so nothing is written. */
  fail?: string;
} = {}) {
  const stored: Stored[] = [];
  let inMemory = false;
  let loads = 0;
  const runModel = (call: RunModelCall) => {
    if (options.fail) return { ok: false, error: { message: options.fail } };
    const args = call.arguments!;
    const name = args.name as string;
    const loaded = !inMemory;
    if (loaded) loads++;
    inMemory = Number(args.leaveModelLoadedSeconds ?? 0) > 0;
    const status = options.outcome?.(name) ?? "ok";
    if (status === "stopped") {
      inMemory = false;
      return {
        ok: false,
        error: {
          message: "the model process (pid 1) stopped before it answered",
        },
      };
    }
    if (status === "error") {
      return {
        ok: false,
        error: { message: "RuntimeError: the model failed" },
      };
    }
    const parsed = options.answer ? options.answer(name) : PARSED;
    stored.push({
      modelName: call.definition!,
      name: `ocr-${name}`,
      version: 3,
      attributes: {
        parsed,
        rawOutput: parsed ? JSON.stringify(parsed) : "I cannot read this",
        model: "baidu/Qianfan-OCR",
        revision: "abc",
        device: "mps",
        loadMs: loaded ? 14000 : 0,
        modelInMemory: !loaded,
      },
    });
    return {
      ok: true,
      resources: [{ name: `ocr-${name}`, specName: "ocr", version: 3 }],
    };
  };
  const queryData = (predicate: string) => {
    const model = /modelName == "([^"]*)"/.exec(predicate)?.[1];
    const name = /(?<![A-Za-z])name == "([^"]*)"/.exec(predicate)?.[1];
    const version = /version == (\d+)/.exec(predicate)?.[1];
    return stored.filter((r) =>
      r.modelName === model && r.name === name &&
      (version === undefined || r.version === Number(version))
    );
  };
  return { runModel, queryData, loads: () => loads };
}

async function withRepo(body: (repoDir: string) => Promise<void>) {
  const repoDir = await Deno.makeTempDir({ prefix: "home-mail-room-" });
  try {
    await Deno.mkdir(`${repoDir}/Inbound/Incoming`, { recursive: true });
    await body(repoDir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

const incoming = (repoDir: string, name: string) =>
  `${repoDir}/Inbound/Incoming/${name}`;

async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

function contextFor(
  repoDir: string,
  method: string,
  q: ReturnType<typeof fakeQianfan>,
  options: {
    stored?: Record<string, Record<string, unknown>>;
    failWrite?: string;
  } = {},
) {
  const test = createModelTestContext({
    globalArgs: {},
    methodName: method,
    repoDir,
    storedResources: options.stored ?? {},
  });
  const calls: RunModelCall[] = [];
  const context = {
    ...test.context,
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) =>
      specName === options.failWrite
        ? Promise.reject(new Error(`write of ${name} failed`))
        : test.context.writeResource(specName, name, data),
    runModel: (call: RunModelCall) => {
      calls.push(call);
      return Promise.resolve(q.runModel(call));
    },
    queryData: (predicate: string) => Promise.resolve(q.queryData(predicate)),
  };
  return { test, context, calls };
}

/** List Incoming as run r1, then scan its first batch. */
async function scan(
  repoDir: string,
  q = fakeQianfan(),
  args: Record<string, unknown> = {},
  options: Parameters<typeof contextFor>[3] = {},
) {
  const { test, context, calls } = contextFor(repoDir, "scanBatch", q, options);
  // deno-lint-ignore no-explicit-any
  const methods = behavior.methods as any;
  await methods.listIncoming.execute({ run: "r1" }, context);
  let error: Error | null = null;
  try {
    await methods.scanBatch.execute({ list: "r1", batch: 0, ...args }, context);
  } catch (e) {
    error = e as Error;
  }
  const resources = test.getWrittenResources();
  const summary = resources.find((r) => r.specName === "scanBatch")!
    .data as {
      letters: Record<string, unknown>[];
      batches: unknown[];
      loadMs: number | null;
      error: string | null;
    };
  return {
    error,
    summary,
    calls: calls.filter((c) => c.method === "extract"),
    allCalls: calls,
    details: resources.filter((r) => r.specName === "details"),
    files: test.getWrittenFiles(),
    logs: test.getLogs().map((l) => JSON.stringify(l)).join("\n"),
  };
}

Deno.test("listIncoming splits Incoming into batches, leaving what maxBatches excludes", async () => {
  await withRepo(async (repoDir) => {
    for (let i = 0; i < 5; i++) {
      await Deno.writeFile(incoming(repoDir, `l${i}.pdf`), SAMPLE);
    }
    const { test, context } = contextFor(
      repoDir,
      "listIncoming",
      fakeQianfan(),
    );
    // deno-lint-ignore no-explicit-any
    await (behavior.methods.listIncoming.execute as any)(
      { run: "r1", batchSize: 2, maxBatches: 2 },
      context,
    );
    const list = test.getWrittenResources()[0];
    assertEquals(list.name, "incoming-r1");
    const data = list.data as {
      total: number;
      waiting: number;
      batches: { index: number; files: { path: string }[] }[];
    };
    assertEquals(data.total, 5);
    assertEquals(data.waiting, 1);
    assertEquals(
      data.batches.map((b) =>
        b.files.map((f) => f.path.slice(f.path.lastIndexOf("/") + 1))
      ),
      [["l0.pdf", "l1.pdf"], ["l2.pdf", "l3.pdf"]],
    );
  });
});

Deno.test("scanBatch reads a letter's top with one extract, records it by content and moves it to ReadyToFile", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "Water Bill.pdf"), SAMPLE);
    const { error, summary, calls, details, files } = await scan(repoDir);

    assertEquals(error, null);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].definition, "qianfan-ocr");
    assertEquals(calls.map((c) => [c.arguments?.name, c.arguments?.prompt]), [[
      SHORT,
      DEFAULT_PROMPT,
    ]]);

    assertEquals(details.map((d) => d.name), [`details-${SHORT}`]);
    const d = details[0].data as Record<string, unknown>;
    assertEquals(d.sender, "Fenwick Valley Water");
    assertEquals(d.documentType, "statement");
    assertEquals(d.contentHash, HASH);
    assertEquals(d.originalName, "Water Bill.pdf");
    assertEquals(d.fraction, 0.25);
    assertEquals(files.map((f) => f.name), [`header-${SHORT}`]);

    const moved = `${repoDir}/Inbound/ReadyToFile/Water Bill.pdf`;
    assertEquals(await exists(moved), true);
    assertEquals(await exists(incoming(repoDir, "Water Bill.pdf")), false);
    assertEquals(summary.letters[0].status, "read");
    assertEquals(summary.letters[0].movedTo, moved);
  });
});

/** A one-page blank PDF, its page the given size in points. */
function blankPdf(width: number, height: number): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] >>`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

Deno.test("scanBatch records a long, narrow page as a receipt, whatever the model called it", async () => {
  await withRepo(async (repoDir) => {
    // A card receipt: 80mm by 200mm.
    await Deno.writeFile(incoming(repoDir, "till.pdf"), blankPdf(227, 567));
    const { details } = await scan(repoDir);
    const d = details[0].data as Record<string, unknown>;
    assertEquals(d.documentType, "receipt");
    assertEquals(d.documentTypeRaw, "Statement");
  });
});

Deno.test("scanBatch reads the whole page of a letter whose top showed no sender, with a second extract", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const q = fakeQianfan({
      answer: (name) =>
        name.endsWith("-page") ? PARSED : { ...PARSED, sender: null },
    });
    const { summary, calls, details } = await scan(repoDir, q);

    assertEquals(calls.length, 2);
    assertEquals(calls[1].arguments?.name, `${SHORT}-page`);
    const d = details[0].data as Record<string, unknown>;
    assertEquals(d.sender, "Fenwick Valley Water");
    assertEquals(d.fraction, 1);
    assertEquals(summary.letters[0].fullPage, true);
    assertEquals(summary.letters[0].status, "read");
  });
});

Deno.test("scanBatch keeps the top's answer when the whole page's held no JSON", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const q = fakeQianfan({
      answer: (name) =>
        name.endsWith("-page") ? null : { ...PARSED, date: null },
    });
    const { summary, details } = await scan(repoDir, q);
    const d = details[0].data as Record<string, unknown>;
    assertEquals([d.parsedOk, d.fraction, d.date], [true, 0.25, null]);
    // Missing a date is for a person to settle, not a failure.
    assertEquals(summary.letters[0].status, "read");
    assertEquals(await exists(`${repoDir}/Inbound/ReadyToFile/a.pdf`), true);
  });
});

Deno.test("scanBatch reads only the top when retryFullPage is off", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const q = fakeQianfan({ answer: () => ({ ...PARSED, sender: null }) });
    const { calls } = await scan(repoDir, q, { retryFullPage: false });
    assertEquals(calls.length, 1);
  });
});

Deno.test("scanBatch moves a file that is not a PDF to Failed without sending it to the model", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(
      incoming(repoDir, "junk.pdf"),
      new TextEncoder().encode("not a pdf"),
    );
    const { error, summary, calls } = await scan(repoDir);
    assertEquals(error, null);
    assertEquals(calls.length, 0);
    assertEquals(summary.letters[0].status, "unreadable");
    assertEquals(await exists(`${repoDir}/Inbound/Failed/junk.pdf`), true);
  });
});

Deno.test("scanBatch moves a letter to Failed when neither read gave JSON, keeping what was read", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { summary, details } = await scan(
      repoDir,
      fakeQianfan({ answer: () => null }),
    );
    assertEquals(summary.letters[0].status, "unreadable");
    assertEquals((details[0].data as Record<string, unknown>).parsedOk, false);
    assertEquals(await exists(`${repoDir}/Inbound/Failed/a.pdf`), true);
  });
});

Deno.test("scanBatch moves a letter the model failed on twice to Failed", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { summary, calls } = await scan(
      repoDir,
      fakeQianfan({ outcome: () => "error" }),
    );
    assertEquals(calls.length, 2);
    assertEquals(summary.letters[0].status, "unreadable");
    assertEquals(summary.letters[0].error, "RuntimeError: the model failed");
    assertEquals(await exists(`${repoDir}/Inbound/Failed/a.pdf`), true);
  });
});

Deno.test("scanBatch leaves letters in Incoming and fails, after recording why, when the model cannot run", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { error, summary } = await scan(
      repoDir,
      fakeQianfan({ fail: "no such behavior" }),
    );
    assertStringIncludes(
      error!.message,
      "swamp behavior create @zts/qianfan-ocr",
    );
    assertStringIncludes(summary.error!, "no such behavior");
    assertEquals(summary.letters[0].status, "notRun");
    assertEquals(await exists(incoming(repoDir, "a.pdf")), true);
  });
});

/** Three different letters: the sample, and two blank pages. */
async function threeLetters(repoDir: string) {
  await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
  await Deno.writeFile(incoming(repoDir, "b.pdf"), blankPdf(595, 842));
  await Deno.writeFile(incoming(repoDir, "c.pdf"), blankPdf(612, 792));
}

Deno.test("scanBatch reads a batch with one load of the model and leaves it in memory for 90 seconds", async () => {
  await withRepo(async (repoDir) => {
    await threeLetters(repoDir);
    const q = fakeQianfan({
      answer: (name) => name === SHORT ? { ...PARSED, sender: null } : PARSED,
    });
    const { error, summary, calls, allCalls } = await scan(repoDir, q);

    assertEquals(error, null);
    assertEquals(calls.length, 4);
    assertEquals(
      calls.map((c) => c.arguments?.leaveModelLoadedSeconds),
      [90, 90, 90, 90],
    );
    // No stop, and nothing else: the model frees itself.
    assertEquals(allCalls.map((c) => c.method), [
      "extract",
      "extract",
      "extract",
      "extract",
    ]);
    assertEquals(q.loads(), 1);
    assertEquals(summary.letters.map((l) => l.status), [
      "read",
      "read",
      "read",
    ]);
    assertEquals(summary.batches, []);
    assertEquals(summary.loadMs, 14000);
  });
});

Deno.test("scanBatch fails and says to update @zts/qianfan-ocr when the installed one is older than 2026.12.28.1", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    await Deno.writeFile(incoming(repoDir, "b.pdf"), blankPdf(595, 842));
    const { error, summary, calls } = await scan(
      repoDir,
      fakeQianfan({
        fail:
          "Unknown argument(s): leaveModelLoadedSeconds. Valid arguments are: imagePath, prompt, maxNewTokens, model, revision, name, lockTimeoutSeconds, uvPath, hfHome",
      }),
    );
    for (const text of [error!.message, summary.error!]) {
      assertStringIncludes(text, "2026.12.28.1");
      assertStringIncludes(text, "swamp extension update @zts/qianfan-ocr");
    }
    assertEquals(calls.length, 1);
    assertEquals(summary.letters.map((l) => l.status), ["notRun", "notRun"]);
    assertEquals(await exists(incoming(repoDir, "a.pdf")), true);
    assertEquals(await exists(incoming(repoDir, "b.pdf")), true);
  });
});

Deno.test("scanBatch goes on to the next letter when the model fails on one", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    await Deno.writeFile(incoming(repoDir, "b.pdf"), blankPdf(595, 842));
    const q = fakeQianfan({
      outcome: (name) => name.startsWith(SHORT) ? "error" : "ok",
    });
    const { error, summary } = await scan(repoDir, q);
    assertEquals(error, null);
    assertEquals(summary.letters.map((l) => l.status), ["unreadable", "read"]);
    assertEquals(await exists(`${repoDir}/Inbound/Failed/a.pdf`), true);
    assertEquals(await exists(`${repoDir}/Inbound/ReadyToFile/b.pdf`), true);
    assertEquals(q.loads(), 1);
  });
});

Deno.test("scanBatch stops reading when the model stops part way, and leaves the letters it did not read in Incoming", async () => {
  await withRepo(async (repoDir) => {
    await threeLetters(repoDir);
    let reads = 0;
    // The second read is the top of the second letter.
    const q = fakeQianfan({ outcome: () => ++reads === 2 ? "stopped" : "ok" });
    const { error, summary, calls } = await scan(repoDir, q);
    assertStringIncludes(error!.message, "stopped before it answered");
    assertEquals(calls.length, 2);
    assertEquals(summary.letters.map((l) => l.status), [
      "read",
      "notRun",
      "notRun",
    ]);
    assertEquals(await exists(`${repoDir}/Inbound/ReadyToFile/a.pdf`), true);
    assertEquals(await exists(incoming(repoDir, "b.pdf")), true);
    assertEquals(await exists(incoming(repoDir, "c.pdf")), true);
    assertEquals(q.loads(), 1);
  });
});

Deno.test("scanBatch says to use a smaller batchSize when the batch needs more reads than swamp allows", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { error, summary } = await scan(
      repoDir,
      fakeQianfan({
        fail:
          "Maximum cross-behavior invocation count (100) exceeded in this execution. Reduce the number of runModel calls.",
      }),
    );
    assertStringIncludes(error!.message, "batchSize of 50 or less");
    assertEquals(summary.letters[0].status, "notRun");
    assertEquals(await exists(incoming(repoDir, "a.pdf")), true);
  });
});

Deno.test("scanBatch does not read a letter again that was read before; it moves it on", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "again.pdf"), SAMPLE);
    const { summary, calls } = await scan(repoDir, fakeQianfan(), {}, {
      stored: { [`details-${SHORT}`]: { contentHash: HASH } },
    });
    assertEquals(calls.length, 0);
    assertEquals(summary.letters[0].status, "known");
    assertEquals(
      await exists(`${repoDir}/Inbound/ReadyToFile/again.pdf`),
      true,
    );
  });
});

Deno.test("scanBatch names each letter it did not read again, and when it was read", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "again.pdf"), SAMPLE);
    const readAt = "2026-11-06T15:23:22.983Z";
    const { summary, logs } = await scan(repoDir, fakeQianfan(), {}, {
      stored: {
        [`details-${SHORT}`]: { contentHash: HASH, scannedAt: readAt },
      },
    });
    assertEquals(summary.letters[0].readBefore, readAt);
    assertStringIncludes(logs, "again.pdf");
    assertStringIncludes(logs, readAt);
  });
});

Deno.test("scanBatch removes a scratch dir a killed batch left over a day ago, and no newer one", async () => {
  const stale = await Deno.makeTempDir({ prefix: "home-mail-room-scan-" });
  const recent = await Deno.makeTempDir({ prefix: "home-mail-room-scan-" });
  const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await Deno.utime(stale, longAgo, longAgo);
  try {
    await withRepo(async (repoDir) => {
      await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
      await scan(repoDir);
    });
    assertEquals(await exists(stale), false);
    assertEquals(await exists(recent), true);
  } finally {
    await Deno.remove(stale, { recursive: true }).catch(() => {});
    await Deno.remove(recent, { recursive: true });
  }
});

Deno.test("scanBatch reads two copies of a letter once and moves both", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    await Deno.writeFile(incoming(repoDir, "b.pdf"), SAMPLE);
    const { summary, calls } = await scan(repoDir);
    assertEquals(calls.length, 1);
    assertEquals(summary.letters.map((l) => l.status), ["read", "read"]);
    assertEquals(await exists(`${repoDir}/Inbound/ReadyToFile/a.pdf`), true);
    assertEquals(await exists(`${repoDir}/Inbound/ReadyToFile/b.pdf`), true);
  });
});

Deno.test("scanBatch skips a listed letter that left Incoming and reads the rest", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    await Deno.writeFile(
      incoming(repoDir, "gone.pdf"),
      new TextEncoder().encode("x"),
    );
    const q = fakeQianfan();
    const { test, context } = contextFor(repoDir, "scanBatch", q);
    // deno-lint-ignore no-explicit-any
    const methods = behavior.methods as any;
    await methods.listIncoming.execute({ run: "r1" }, context);
    await Deno.remove(incoming(repoDir, "gone.pdf"));
    await methods.scanBatch.execute({ list: "r1", batch: 0 }, context);
    const summary = test.getWrittenResources().find((r) =>
      r.specName === "scanBatch"
    )!.data as { letters: { status: string }[] };
    assertEquals(summary.letters.map((l) => l.status), ["read", "gone"]);
  });
});

Deno.test("scanBatch leaves a letter in Incoming when its details cannot be written", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { test, context } = contextFor(repoDir, "scanBatch", fakeQianfan(), {
      failWrite: "details",
    });
    // deno-lint-ignore no-explicit-any
    const methods = behavior.methods as any;
    await methods.listIncoming.execute({ run: "r1" }, context);
    await assertRejects(
      () => methods.scanBatch.execute({ list: "r1", batch: 0 }, context),
      Error,
      "left in Incoming",
    );
    assertEquals(await exists(incoming(repoDir, "a.pdf")), true);
    assertEquals(test.getWrittenFiles().length, 0);
  });
});

Deno.test("scanBatch keeps the letters' contents out of its logs", async () => {
  await withRepo(async (repoDir) => {
    await Deno.writeFile(incoming(repoDir, "a.pdf"), SAMPLE);
    const { logs } = await scan(repoDir);
    assertEquals(logs.includes("Fenwick"), false);
  });
});

Deno.test("normaliseDocumentType matches the set regardless of case and spacing", () => {
  assertEquals(normaliseDocumentType("Statement "), {
    documentType: "statement",
    documentTypeRaw: "Statement ",
  });
  assertEquals(normaliseDocumentType("BILL").documentType, "bill");
  for (const t of DOCUMENT_TYPES) {
    assertEquals(normaliseDocumentType(t).documentType, t);
  }
});

Deno.test("normaliseDocumentType maps other words to other and keeps them", () => {
  assertEquals(normaliseDocumentType("tax demand"), {
    documentType: "other",
    documentTypeRaw: "tax demand",
  });
});

Deno.test("normaliseDocumentType maps a missing or empty type to null, not other", () => {
  for (
    const raw of [
      null,
      undefined,
      "",
      "  ",
      "unknown",
      "Unknown",
      "none",
      "null",
      "N/A",
    ]
  ) {
    assertEquals(normaliseDocumentType(raw).documentType, null, String(raw));
  }
  assertEquals(normaliseDocumentType("unknown").documentTypeRaw, "unknown");
  assertEquals(normaliseDocumentType(undefined).documentTypeRaw, null);
});

Deno.test("toDetails coerces fields and drops empty references", () => {
  const d = toDetails({
    sender: { name: "Fenwick" },
    date: 20261014,
    recipient: "",
    reference_numbers: { a: "1", b: null, c: 2 },
    other_details: ["not", "an", "object"],
  });
  assertEquals(d.sender, '{"name":"Fenwick"}');
  assertEquals(d.date, "20261014");
  assertEquals(d.recipient, null);
  assertEquals(d.recipientAddress, null);
  assertEquals(d.referenceNumbers, { a: "1", c: "2" });
  assertEquals(d.otherDetails, {});
});
