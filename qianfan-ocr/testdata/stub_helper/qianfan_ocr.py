"""The real helper with a stand-in for the model, for the Deno tests.

It is named qianfan_ocr.py so that stop, and the helper itself, take a
process running it for a helper. Controls, from the environment:
  STUB_LOADS       file to append a line to for each load of the model
  STUB_LOAD_S      seconds a load takes (default 0)
  STUB_GENERATE_S  seconds a read takes (default 0)
The answer to every read is {"text": "<the image file's stem>"}.
"""

import importlib.util
import os
import sys
import time
from pathlib import Path

real = Path(__file__).resolve().parent.parent.parent / "helper" / "qianfan_ocr.py"
spec = importlib.util.spec_from_file_location("real_qianfan_ocr", real)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def load_model(path):
    loads = os.environ.get("STUB_LOADS")
    if loads:
        with open(loads, "a") as handle:
            handle.write(f"{os.getpid()}\n")
    time.sleep(float(os.environ.get("STUB_LOAD_S", "0")))
    return {"device": "cpu", "dtype": "float32"}


def generate_one(loaded, image, prompt, max_new_tokens):
    time.sleep(float(os.environ.get("STUB_GENERATE_S", "0")))
    return '{"text": "%s"}' % Path(image).stem, 1


helper.cached_snapshot = lambda model_id, revision: "/hf"
helper.load_model = load_model
helper.generate_one = generate_one

sys.exit(helper.main(sys.argv[1:]))
