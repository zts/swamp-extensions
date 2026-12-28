// Runs extract once, as swamp would, in a process of its own, so a test can
// show that two separate processes share one model in memory. Arguments: the
// fake uv's path, the repo dir, and the method's arguments as JSON. Prints
// the resources it wrote as JSON; a method that throws exits 1 with the
// error's message on stderr.
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261023.61";
import { behavior } from "../qianfan_ocr.ts";

const [uvPath, repoDir, args] = Deno.args;
const test = createModelTestContext({
  globalArgs: { uvPath },
  methodName: "extract",
  repoDir,
});
try {
  await behavior.methods.extract.execute(
    JSON.parse(args),
    // deno-lint-ignore no-explicit-any
    { ...test.context, extensionFile: (path: string) => `/ext/${path}` } as any,
  );
} catch (error) {
  console.error((error as Error).message);
  Deno.exit(1);
}
console.log(JSON.stringify(test.getWrittenResources()));
