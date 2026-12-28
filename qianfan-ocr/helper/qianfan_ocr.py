# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "huggingface-hub>=2.4.0",
#     "pillow>=10",
#     "torch>=2.5",
#     "torchvision>=0.20",
#     "transformers>=4.57",
# ]
# ///
"""Run Qianfan-OCR locally on one image, for the @zts/qianfan-ocr behavior.

Usage: qianfan_ocr.py [--watch-stdin] SUBCOMMAND ...

Subcommands print one JSON object on stdout; progress goes to stderr.
  install  [--model ID] [--revision SHA]
      Download the model at that revision into the Hugging Face cache, unless
      it is already there in full.
  extract  --image PATH --prompt TEXT [--model ID] [--revision SHA]
           [--max-new-tokens N] [--batch-id ID] [--lock-timeout SECONDS]
           [--leave-model-loaded SECONDS]
      Read the image with the model. Never downloads: a model that is not
      fully cached is an error that says to run install. With
      --leave-model-loaded above 0, the model is loaded by a model process
      (serve, below) that outlives this run; a run that finds a model process
      has it read the image and loads nothing, and its result has
      "modelInMemory": true. A model process with another model or revision
      is an error that says to run stop.
  extract-batch  [--model ID] [--revision SHA] [--batch-id ID]
                 [--lock-timeout SECONDS]
      Read many images with one load of the model. The first line of stdin is
      a JSON list of {"id", "image", "prompt", "maxNewTokens"}; the caller
      sends nothing more, and with --watch-stdin keeps stdin open until this
      exits. Prints JSON lines instead of
      one object: {"type": "start", ...}, then one {"type": "item", "id", ...}
      per image as it finishes (with "error" for an image that failed), then
      {"type": "end", "count"}. Each line is flushed as it is written, so a
      crash keeps the items that finished. Never downloads, like extract.
      Fails when a model process holds the model: it never uses one.
  serve  --model ID --revision SHA --idle-seconds N --lock-fd FD
         [--batch-id ID]
      The model process; extract starts it, nothing else does. It inherits
      the held model lock as FD and keeps it for its whole life, loads the
      model, and reads one image per connection to model.sock beside the
      lock. It exits once N seconds pass after the load or the last read
      with no new read. Its stderr is serve.log beside the lock.

With --watch-stdin, the helper exits as soon as its stdin closes: the caller
holds it open for the whole run, so a caller that dies, even by SIGKILL, takes
the helper with it. uv run passes stdin through to this script.

While it holds the model lock, the helper records itself in holder.json beside
the lock: {"pid", "parentPid", "startedAt", "command", "batchId"}. A helper
that is killed leaves the file behind, so it names the holder only while that
PID is alive and a qianfan_ocr.py process. --batch-id is what it records as
batchId; --lock-timeout gives up waiting for the lock after that many seconds.

The first line on stderr is always STARTED, so the caller can tell a failure
of this script from uv failing before it ran. A handled error prints
{"error": "..."} on stdout and exits 1; for extract-batch, only before its
start line.

torch, transformers, PIL and huggingface_hub are imported inside functions, so
the module and its tests import with the standard library only.
"""

import argparse
import contextlib
import fcntl
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

STARTED = "qianfan-ocr helper started"

DEFAULT_MODEL = "baidu/Qianfan-OCR"

# baidu/Qianfan-OCR main as of 2026-04-29. One extension version always runs
# the same weights; install and extract take --revision to choose others.
DEFAULT_REVISION = "623bf5d20d446abdb36606aa4547cd0c18886fe5"


class HelperError(Exception):
    """An error reported to the caller as {"error": ...} on stdout."""


class ServerGone(Exception):
    """The model process went away before it greeted this run."""


def parse_model_json(raw):
    """Best-effort parse of a JSON object from model output; None if there isn't one."""
    fenced = re.search(r"```(?:json)?\s*(.*?)```", raw, re.DOTALL)
    candidate = fenced.group(1) if fenced else raw
    start, end = candidate.find("{"), candidate.rfind("}")
    if start == -1 or end < start:
        return None
    try:
        parsed = json.loads(candidate[start : end + 1])
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def pick_device(mps_available, cuda_available):
    """The device and dtype name to run on: MPS, then CUDA, then CPU in float32."""
    if mps_available:
        return "mps", "bfloat16"
    if cuda_available:
        return "cuda", "bfloat16"
    return "cpu", "float32"


def lock_path():
    """The machine-wide lock file that runs of the model take turns on."""
    cache = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(cache) / "qianfan-ocr" / "model.lock"


def socket_path():
    """Where a model process listens, beside the lock."""
    return lock_path().parent / "model.sock"


def serve_log_path():
    """The model process's stderr, beside the lock."""
    return lock_path().parent / "serve.log"


def connect_server():
    """A connection to the model process, or None when none is listening."""
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        conn.connect(str(socket_path()))
    except OSError:  # no socket, nothing listening, or a path too long
        conn.close()
        return None
    return conn


# qianfan_ocr.py as a whole argument or the end of a path, not part of a
# longer name such as test_qianfan_ocr.py.
HELPER_COMMAND = re.compile(r"(^|[\s/])qianfan_ocr\.py(\s|$)")


def is_helper_process(pid):
    """Whether pid is a live process running qianfan_ocr.py, so a PID the OS
    has since given to something else is never taken for a helper. Without
    ps (slim Linux images lack it), no process is."""
    try:
        result = subprocess.run(
            ["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True
        )
    except OSError:
        return False
    return result.returncode == 0 and bool(HELPER_COMMAND.search(result.stdout.strip()))


def read_holder(path):
    """The holder record beside the lock at path, or None."""
    try:
        holder = json.loads((Path(path).parent / "holder.json").read_text())
    except (OSError, json.JSONDecodeError):
        return None
    return holder if isinstance(holder, dict) else None


def describe_holder(holder, is_helper):
    """Who holds the lock, as far as a holder record that may be stale says."""
    pid = holder.get("pid") if holder else None
    if not isinstance(pid, int) or not is_helper(pid):
        return "held by an unknown process"
    return (
        f"held by pid {pid} ({holder.get('command')} {holder.get('batchId')}, "
        f"since {holder.get('startedAt')})"
    )


def write_holder(path, owner):
    """Record this process as the lock's holder, atomically."""
    holder = Path(path).parent / "holder.json"
    record = {
        "pid": os.getpid(),
        "parentPid": os.getppid(),
        "startedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace(
            "+00:00", "Z"
        ),
        "command": None,
        "batchId": None,
        **(owner or {}),
    }
    temp = holder.with_name(f"holder.json.{os.getpid()}.tmp")
    temp.write_text(json.dumps(record))
    os.replace(temp, holder)


def remove_holder(path):
    """Remove the holder record, but only while it still names this process:
    the next holder may already have written its own."""
    holder = read_holder(path)
    if holder and holder.get("pid") == os.getpid():
        (Path(path).parent / "holder.json").unlink(missing_ok=True)


@contextlib.contextmanager
def model_lock(path, owner=None, timeout=None, held=None, is_helper=is_helper_process):
    """Hold an exclusive lock on path; yields {"ms": time spent waiting, ...}.

    One model load needs about 10GB of memory, so runs from any swamp instance
    or repo on this machine load and generate one at a time. While it waits,
    it says who holds the lock; with timeout, it gives up after that many
    seconds. Once it has the lock, it records owner in holder.json.

    held, when given, is called each time the lock is found held. If it
    raises, the wait ends with that error. If it returns something other than
    None, the wait ends without the lock: the yielded "served" is that value,
    and there is no holder record and nothing to release. Otherwise "served"
    is None and "fd" is the lock's descriptor. A body that passes the lock on
    to a child sets "handed_over": the descriptor is then closed without
    unlocking, since an unlock would release the lock the child inherited.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    waited = {"ms": 0, "served": None, "fd": None}
    with open(path, "a") as handle:
        start = time.monotonic()
        said = False
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                pass
            if held is not None:
                waited["served"] = held()
                if waited["served"] is not None:
                    break
            if not said:
                held_by = describe_holder(read_holder(path), is_helper)
                print(
                    f"waiting for the model lock {path}, {held_by}",
                    file=sys.stderr,
                    flush=True,
                )
                said = True
            if timeout is not None and time.monotonic() - start >= timeout:
                held_by = describe_holder(read_holder(path), is_helper)
                raise HelperError(
                    f"gave up after {timeout:g}s waiting for the model "
                    f"lock {path}, {held_by}"
                )
            time.sleep(0.2)
        waited["ms"] = int((time.monotonic() - start) * 1000)
        if waited["served"] is not None:
            yield waited
            return
        waited["fd"] = handle.fileno()
        try:
            write_holder(path, owner)
            yield waited
        finally:
            remove_holder(path)
            if not waited.get("handed_over"):
                fcntl.flock(handle, fcntl.LOCK_UN)


def cached_snapshot(model_id, revision):
    """The local path of a complete cached snapshot, or raise HelperError."""
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    try:
        return snapshot_download(model_id, revision=revision, local_files_only=True)
    except LocalEntryNotFoundError as error:
        raise HelperError(
            f"model {model_id}@{revision} is not in the Hugging Face cache; run install"
        ) from error


def install(model_id, revision):
    from huggingface_hub import snapshot_download

    try:
        path = cached_snapshot(model_id, revision)
        already = True
    except HelperError:
        print(f"downloading {model_id}@{revision}", file=sys.stderr, flush=True)
        path = snapshot_download(model_id, revision=revision)
        already = False
    return {
        "model": model_id,
        "revision": revision,
        "modelAlreadyCached": already,
        "path": path,
    }


def load_model(path):
    """Load the cached snapshot at path onto the best device; what generate_one needs."""
    import torch
    from transformers import AutoModelForImageTextToText, AutoProcessor

    device, dtype_name = pick_device(
        torch.backends.mps.is_available(), torch.cuda.is_available()
    )
    print(f"loading {path} on {device} ({dtype_name})", file=sys.stderr, flush=True)
    model = (
        AutoModelForImageTextToText.from_pretrained(path, dtype=getattr(torch, dtype_name))
        .to(device)
        .eval()
    )
    # The model's config.json has no transformers_version, so transformers
    # cannot rule out a Mistral tokenizer from a local path and warns about
    # Mistral's regex. The tokenizer is Qwen2's; fix_mistral_regex=True
    # would swap in Mistral's pre-tokenizer regex, so say False.
    processor = AutoProcessor.from_pretrained(path, fix_mistral_regex=False)
    return {"model": model, "processor": processor, "device": device, "dtype": dtype_name}


def generate_one(loaded, image, prompt, max_new_tokens):
    """The model's answer for one image and prompt, and the milliseconds it took."""
    import torch
    from PIL import Image

    model, processor, device = loaded["model"], loaded["processor"], loaded["device"]
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "image", "image": Image.open(image).convert("RGB")},
                {"type": "text", "text": prompt},
            ],
        }
    ]
    inputs = processor.apply_chat_template(
        messages,
        add_generation_prompt=True,
        tokenize=True,
        return_dict=True,
        return_tensors="pt",
    ).to(device)

    print("generating", file=sys.stderr, flush=True)
    start = time.monotonic()
    with torch.no_grad():
        output_ids = model.generate(**inputs, max_new_tokens=max_new_tokens, do_sample=False)
    generated = output_ids[:, inputs["input_ids"].shape[1] :]
    raw = processor.batch_decode(generated, skip_special_tokens=True)[0].strip()
    return raw, int((time.monotonic() - start) * 1000)


def send_line(conn, obj):
    conn.sendall(json.dumps(obj).encode() + b"\n")


def read_line(conn):
    """One JSON line from conn as an object, or None if it ended first or
    held something else."""
    data = b""
    while not data.endswith(b"\n"):
        chunk = conn.recv(65536)
        if not chunk:
            return None
        data += chunk
    try:
        value = json.loads(data)
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None


def start_server(lock_fd, model_id, revision, idle_seconds, batch_id):
    """Start the model process, detached, with the held lock as lock_fd.

    It runs sys.argv[0], not __file__, so a test stub that wraps this script
    is what runs again. It gets its own session and none of this run's pipes,
    so it outlives the run, a cancelled swamp and a killed one.
    """
    args = [
        sys.executable,
        os.path.abspath(sys.argv[0]),
        "serve",
        f"--model={model_id}",
        f"--revision={revision}",
        f"--idle-seconds={idle_seconds:g}",
        f"--lock-fd={lock_fd}",
    ]
    if batch_id is not None:
        args.append(f"--batch-id={batch_id}")
    with open(serve_log_path(), "w") as log:
        return subprocess.Popen(
            args,
            pass_fds=[lock_fd],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=log,
        )


def serve_one(conn, hello, loaded):
    """Greet one connection and read the image it asks for; whether a read
    ran. A peer that closes, stalls or sends something else gets nothing."""
    conn.settimeout(10)
    send_line(conn, hello)
    request = read_line(conn)
    if (
        request is None
        or not isinstance(request.get("image"), str)
        or not isinstance(request.get("prompt"), str)
        or not isinstance(request.get("maxNewTokens"), int)
    ):
        return False
    conn.settimeout(None)
    try:
        raw, generate_ms = generate_one(
            loaded, request["image"], request["prompt"], request["maxNewTokens"]
        )
        answer = {"rawOutput": raw, "generateMs": generate_ms}
    except Exception as error:  # one bad image must not stop the model process
        answer = {"error": f"{type(error).__name__}: {error}"}
    try:
        send_line(conn, answer)
    except OSError:
        pass  # the run that asked has gone; the read still counts
    return True


def serve(model_id, revision, idle_seconds, lock_fd, batch_id=None):
    """The model process: hold the lock lock_fd for life, load the model, and
    read one image per connection until idle_seconds pass with no read.

    The idle length comes only from here, so no later run changes it. A
    failure to bind or to load is left to raise: the traceback lands in
    serve.log and the run that started this reports it.
    """
    lock = lock_path()
    write_holder(lock, {"command": "serve", "batchId": batch_id})
    path = socket_path()
    path.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        mask = os.umask(0o177)
        try:
            listener.bind(str(path))
        finally:
            os.umask(mask)
        listener.listen(64)
        load_start = time.monotonic()
        loaded = load_model(cached_snapshot(model_id, revision))
        hello = {
            "type": "hello",
            "pid": os.getpid(),
            "model": model_id,
            "revision": revision,
            "device": loaded.get("device"),
            "dtype": loaded.get("dtype"),
            "loadMs": int((time.monotonic() - load_start) * 1000),
            "leaveModelLoadedSeconds": idle_seconds,
        }
        deadline = time.monotonic() + idle_seconds
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            listener.settimeout(left)
            # Any error on one connection (a peer that closed before it was
            # greeted, such as extract-batch's check or a cancelled run)
            # ends that connection only: nothing but the idle period and
            # stop may end this process.
            try:
                conn, _ = listener.accept()
            except socket.timeout:
                break
            except OSError:
                continue
            try:
                with conn:
                    read = serve_one(conn, hello, loaded)
            except OSError:
                read = False
            if read:
                deadline = time.monotonic() + idle_seconds
        print(
            f"no read for {idle_seconds:g}s: releasing the model", file=sys.stderr, flush=True
        )
    finally:
        listener.close()
        path.unlink(missing_ok=True)
        remove_holder(lock)
        os.close(lock_fd)


def ask_server(conn, request, model_id, revision, timeout=None, limit=None):
    """Have the model process on conn read one image: (its hello, its answer).

    Waits its turn, at most timeout seconds when given, for the hello; limit
    is the whole wait the caller allowed, which giving up reports. A
    model process with another model or revision is an error that says to run
    stop. ServerGone means the model process ended before the hello.
    """
    with conn:
        conn.settimeout(timeout)
        try:
            hello = read_line(conn)
        except socket.timeout:
            held_by = describe_holder(read_holder(lock_path()), is_helper_process)
            raise HelperError(
                f"gave up after {limit or timeout:g}s waiting for the model in memory, "
                f"{held_by}"
            ) from None
        except OSError:
            hello = None
        if hello is None:
            raise ServerGone()
        pid = hello.get("pid")
        if (hello.get("model"), hello.get("revision")) != (model_id, revision):
            raise HelperError(
                f"model {hello.get('model')}@{hello.get('revision')} is in memory "
                f"(pid {pid}), left by an extract run with leaveModelLoadedSeconds; "
                f"this run asked for {model_id}@{revision}. Run the stop method to "
                "remove the model in memory, then run again"
            )
        conn.settimeout(None)
        try:
            send_line(conn, request)
            answer = read_line(conn)
        except OSError:
            answer = None
        if answer is None:
            raise HelperError(f"the model process (pid {pid}) stopped before it answered")
        if isinstance(answer.get("error"), str):
            raise HelperError(answer["error"])
        return hello, answer


def serve_log_tail(lines=20):
    try:
        text = serve_log_path().read_text(errors="replace")
    except OSError:
        return ""
    return "\n".join(text.splitlines()[-lines:])


def extract(
    image,
    prompt,
    model_id,
    revision,
    max_new_tokens,
    batch_id=None,
    lock_timeout=None,
    leave_loaded=0,
):
    if not Path(image).is_file():
        raise HelperError(f"image not found: {image}")
    try:
        path = cached_snapshot(model_id, revision)
    except HelperError:
        # With a model in memory, a model or revision that is not installed
        # must get the error that names stop, which only the model process's
        # hello can give; with none, this error stands.
        probe = connect_server()
        if probe is None:
            raise
        probe.close()
        path = None

    owner = {"command": "extract", "batchId": batch_id}
    request = {"image": image, "prompt": prompt, "maxNewTokens": max_new_tokens}
    start = time.monotonic()

    def left():
        if lock_timeout is None:
            return None
        return max(lock_timeout - (time.monotonic() - start), 0.001)

    def result(device, dtype, raw, lock_wait_ms, load_ms, generate_ms):
        return {
            "model": model_id,
            "revision": revision,
            "device": device,
            "dtype": dtype,
            "prompt": prompt,
            "rawOutput": raw,
            "parsed": parse_model_json(raw),
            "lockWaitMs": lock_wait_ms,
            "loadMs": load_ms,
            "generateMs": generate_ms,
        }

    def served(hello, answer, lock_wait_ms, load_ms, in_memory):
        """The result of a read the model process did. Only these results
        say whether the model was in memory; a run that loads the model
        itself keeps the ten keys it always had."""
        return {
            **result(
                hello.get("device"),
                hello.get("dtype"),
                answer.get("rawOutput"),
                lock_wait_ms,
                load_ms,
                answer.get("generateMs"),
            ),
            "modelInMemory": in_memory,
        }

    while True:
        with model_lock(lock_path(), owner, left(), connect_server) as waited:
            if waited["served"] is not None:
                # A model process holds the lock: it reads the image.
                print("using the model in memory", file=sys.stderr, flush=True)
                try:
                    hello, answer = ask_server(
                        waited["served"], request, model_id, revision, left(), lock_timeout
                    )
                except ServerGone:
                    continue  # it ended as this run arrived: take the lock
                lock_wait_ms = int((time.monotonic() - start) * 1000)
                if leave_loaded and hello.get("leaveModelLoadedSeconds") != leave_loaded:
                    print(
                        f"the model stays in memory for "
                        f"{hello.get('leaveModelLoadedSeconds'):g}s after the last read, "
                        f"as the run that loaded it set (pid {hello.get('pid')})",
                        file=sys.stderr,
                        flush=True,
                    )
                return served(hello, answer, lock_wait_ms, 0, True)
            if path is None:
                path = cached_snapshot(model_id, revision)
            if leave_loaded > 0:
                # Hand the lock to a model process that outlives this run.
                server = start_server(waited["fd"], model_id, revision, leave_loaded, batch_id)
                waited["handed_over"] = True
                # Name it as the holder at once, so stop finds it before it
                # has written its own record.
                write_holder(
                    lock_path(),
                    {
                        "pid": server.pid,
                        "parentPid": os.getpid(),
                        "command": "serve",
                        "batchId": batch_id,
                    },
                )
                print(
                    f"started the model process pid {server.pid}; it keeps the model in "
                    f"memory for {leave_loaded:g}s after the last read; its log is "
                    f"{serve_log_path()}",
                    file=sys.stderr,
                    flush=True,
                )
                while (conn := connect_server()) is None:
                    if server.poll() is not None:
                        raise HelperError(
                            f"the model process exited ({server.returncode}) before it "
                            f"listened:\n{serve_log_tail()}"
                        )
                    time.sleep(0.05)
                try:
                    hello, answer = ask_server(conn, request, model_id, revision)
                except ServerGone:
                    raise HelperError(
                        f"the model process stopped before it loaded the model:\n"
                        f"{serve_log_tail()}"
                    ) from None
                return served(hello, answer, waited["ms"], hello.get("loadMs"), False)
            load_start = time.monotonic()
            loaded = load_model(path)
            load_ms = int((time.monotonic() - load_start) * 1000)
            raw, generate_ms = generate_one(loaded, image, prompt, max_new_tokens)
            return result(
                loaded["device"], loaded["dtype"], raw, waited["ms"], load_ms, generate_ms
            )


def refuse_model_in_memory():
    """Raise if a model process is listening; extract-batch never uses one."""
    conn = connect_server()
    if conn is None:
        return None
    conn.close()
    held_by = describe_holder(read_holder(lock_path()), is_helper_process)
    raise HelperError(
        f"a model is in memory ({held_by}), left by an extract run with "
        "leaveModelLoadedSeconds. extractBatch does not use it and will not load a "
        "second model. Run the stop method to remove it"
    )


def read_requests(text):
    """The validated list of extract-batch requests in text, a line of JSON."""
    try:
        requests = json.loads(text)
    except json.JSONDecodeError as error:
        raise HelperError(f"cannot read requests from stdin: {error}") from error
    if not isinstance(requests, list):
        raise HelperError("requests must be a list of requests")
    if not requests:
        raise HelperError("requests must hold at least one request")
    seen = set()
    for request in requests:
        if not isinstance(request, dict):
            raise HelperError("each request must be an object")
        for key, kind in (("id", str), ("image", str), ("prompt", str), ("maxNewTokens", int)):
            if not isinstance(request.get(key), kind):
                raise HelperError(f"request {request.get('id')!r} needs {key}")
        if request["id"] in seen:
            raise HelperError(f"duplicate id in requests: {request['id']}")
        seen.add(request["id"])
    return requests


def extract_batch(requests, model_id, revision, emit, batch_id=None, lock_timeout=None):
    """Read every request with one load of the model, emitting a line per item.

    An image that is missing or fails to generate is reported on its own
    item; the rest still run. The model not being cached fails before the
    lock is taken or anything is emitted.
    """
    path = cached_snapshot(model_id, revision)

    owner = {"command": "extract-batch", "batchId": batch_id}
    with model_lock(lock_path(), owner, lock_timeout, refuse_model_in_memory) as waited:
        load_start = time.monotonic()
        loaded = load_model(path)
        emit(
            {
                "type": "start",
                "model": model_id,
                "revision": revision,
                "device": loaded.get("device"),
                "dtype": loaded.get("dtype"),
                "lockWaitMs": waited["ms"],
                "loadMs": int((time.monotonic() - load_start) * 1000),
            }
        )
        for n, request in enumerate(requests, 1):
            print(f"item {n} of {len(requests)}", file=sys.stderr, flush=True)
            item = {"type": "item", "id": request["id"]}
            if not Path(request["image"]).is_file():
                emit({**item, "error": f"image not found: {request['image']}"})
                continue
            try:
                raw, generate_ms = generate_one(
                    loaded, request["image"], request["prompt"], request["maxNewTokens"]
                )
            except Exception as error:  # one bad image must not stop the batch
                emit({**item, "error": f"{type(error).__name__}: {error}"})
                continue
            emit(
                {
                    **item,
                    "rawOutput": raw,
                    "parsed": parse_model_json(raw),
                    "generateMs": generate_ms,
                }
            )
        emit({"type": "end", "count": len(requests)})


def exit_when_stdin_closes():
    """Exit the process, from a daemon thread, once stdin reaches EOF.

    os._exit skips cleanup, but the kernel frees the model lock and memory
    when the process ends; holder.json is left for readers to see is stale.
    """

    def watch():
        try:
            while os.read(0, 4096):
                pass
            print("stdin closed: the caller has gone, stopping", file=sys.stderr, flush=True)
        except OSError:
            pass  # stderr went with the caller: a broken pipe must not stop the exit
        finally:
            os._exit(1)

    threading.Thread(target=watch, name="stdin-watch", daemon=True).start()


def emit_line(obj):
    """Write one JSON line to stdout and flush it at once."""
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--watch-stdin", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)

    i = sub.add_parser("install")
    i.add_argument("--model", default=DEFAULT_MODEL)
    i.add_argument("--revision", default=DEFAULT_REVISION)

    e = sub.add_parser("extract")
    e.add_argument("--image", required=True)
    e.add_argument("--prompt", required=True)
    e.add_argument("--model", default=DEFAULT_MODEL)
    e.add_argument("--revision", default=DEFAULT_REVISION)
    e.add_argument("--max-new-tokens", type=int, default=1024)
    e.add_argument("--leave-model-loaded", type=float, default=0)

    b = sub.add_parser("extract-batch")
    b.add_argument("--model", default=DEFAULT_MODEL)
    b.add_argument("--revision", default=DEFAULT_REVISION)

    s = sub.add_parser("serve")
    s.add_argument("--model", default=DEFAULT_MODEL)
    s.add_argument("--revision", default=DEFAULT_REVISION)
    s.add_argument("--idle-seconds", type=float, required=True)
    s.add_argument("--lock-fd", type=int, required=True)
    s.add_argument("--batch-id")

    for command in (e, b):
        command.add_argument("--batch-id")
        command.add_argument("--lock-timeout", type=float)
    return parser


def main(argv=None):
    print(STARTED, file=sys.stderr, flush=True)
    args = build_parser().parse_args(argv)
    # The requests come first, so the stdin watcher only ever sees the close.
    requests_line = sys.stdin.buffer.readline() if args.command == "extract-batch" else b""
    if args.watch_stdin:
        exit_when_stdin_closes()
    if args.command == "serve":
        # Outside the try: its stdout is /dev/null, so an error must reach
        # serve.log as a traceback, where the run that started it reads it.
        serve(args.model, args.revision, args.idle_seconds, args.lock_fd, args.batch_id)
        return 0
    try:
        if args.command == "install":
            result = install(args.model, args.revision)
        elif args.command == "extract-batch":
            requests = read_requests(requests_line)
            extract_batch(
                requests,
                args.model,
                args.revision,
                emit_line,
                args.batch_id,
                args.lock_timeout,
            )
            return 0
        else:
            result = extract(
                args.image,
                args.prompt,
                args.model,
                args.revision,
                args.max_new_tokens,
                args.batch_id,
                args.lock_timeout,
                args.leave_model_loaded,
            )
    except HelperError as error:
        json.dump({"error": str(error)}, sys.stdout)
        print()
        return 1
    json.dump(result, sys.stdout)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
