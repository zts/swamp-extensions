# @zts/qianfan-ocr reference

This file is the reference for the @zts/qianfan-ocr extension. For the first use
of the extension, read [README.md](README.md).

[uv]: https://docs.astral.sh/uv/

## Requirements in detail

The extension has these requirements:

- The machine must have macOS on Apple silicon, or Linux on x86_64 or aarch64.
- uv must be on `PATH`, or the `uvPath` argument must give its location.
- The model uses about 9.5GB of disk space in the Hugging Face cache.
- The Python environment holds torch and transformers. It uses about 800MB of
  disk space on Apple silicon.
- On Linux x86_64, torch needs the NVIDIA CUDA libraries. They are a download of
  about 3GB, and they use several GB more after the install.
- The load of the model uses about 10GB of memory.

Intel Macs do not work because torch has no wheels for them. Windows does not
work because the lock file of the helper needs POSIX `flock`.

The device for the model depends on the machine:

- On Apple silicon, the model runs on MPS.
- On NVIDIA hardware, the model runs on CUDA.
- On each other machine, the model runs on the CPU, which is slow.

The model runs in a Python helper that [uv][uv] runs. Thus torch and
transformers stay out of the Deno runtime of swamp.

## install

```sh
swamp behavior run ocr install
```

`install` makes the Python environment of the helper and downloads the model.
`install` does not do again the work that is complete, so it is safe to run it
again. Run `install` again after each `swamp extension update`.

On the Mac of the author, the first `install` took 1.5s. At that time the model
was in the Hugging Face cache and torch was in the cache of uv. A repeat of
`install` took 0.4s. If the caches are empty, `install` downloads about 10GB, or
about 13GB on Linux x86_64.

`install` writes one resource, `install`.

`install` sets the download bars of Hugging Face to off. Thus the log of
`install` gives the name of the model that it downloads, but not the progress of
the download.

## extract

`extract` reads one image. These are two examples:

```sh
swamp behavior run ocr extract \
  --input imagePath=scans/page-1.png \
  --input 'prompt=Transcribe all the text in this image.'

swamp behavior run ocr extract \
  --input imagePath=/tmp/invoice.png \
  --input 'prompt=Return JSON with keys "supplier", "invoice_number" and "total".' \
  --input name=invoice-0042
```

Each `extract` writes an `ocr` resource. The name of the resource is `ocr-` and
the stem of the image file, or `ocr-` and the `name` argument. For example,
`scans/page-1.png` gives `ocr-page-1`.

The `ocr` resource has these fields:

| Field           | Description                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| `rawOutput`     | This field is the answer of the model, as the model made it.                                            |
| `parsed`        | This field is the JSON object in the answer, if the answer has one.                                     |
| `parsedOk`      | This field says if `parsed` has a value.                                                                |
| `model`         | This field is the model that ran.                                                                       |
| `revision`      | This field is the revision of the model that ran.                                                       |
| `device`        | This field is `mps`, `cuda` or `cpu`.                                                                   |
| `dtype`         | This field is `bfloat16` or `float32`.                                                                  |
| `lockWaitMs`    | This field is the time of the wait for a different run to end.                                          |
| `loadMs`        | This field is the time of the load of the model.                                                        |
| `modelInMemory` | This field is true if the run used a model that was in memory. It is false if the run loaded the model. |
| `generateMs`    | This field is the time of the generation of the answer.                                                 |
| `image`         | This field is the image that the run read.                                                              |
| `prompt`        | This field is the prompt that the run gave to the model.                                                |

On the Mac of the author, with MPS, the load of the model took 14s. The model
read the sample image in 19s. The full run took about 50s.

If `modelInMemory` is true, `loadMs` is 0.

The load of the model takes most of the time of an `extract`. Each `extract`
loads the model again, unless a model is in memory. For many images, use
`leaveModelLoadedSeconds`.

`extract` never downloads. It runs uv offline and Hugging Face offline. In these
cases, `extract` fails and the message says to run `install`:

- The Python environment does not exist.
- The model is not in the cache.
- A release changed the lock file of the Python environment.

If the helper starts and then fails, `extract` gives the error of the helper.
For example, the operating system can stop the helper for lack of memory.

## leaveModelLoadedSeconds

`leaveModelLoadedSeconds` is an argument of `extract`. Its value is a number of
seconds. The default is 0. With a value more than 0, the model stays in memory
after the run ends:

```sh
swamp behavior run ocr extract \
  --input imagePath=scans/page-1.png \
  --input 'prompt=Transcribe all the text in this image.' \
  --input leaveModelLoadedSeconds=120
```

With the default, or with the value 0, `extract` loads the model and the helper
stops when the run ends. No process stays on the machine.

With a value more than 0, the helper starts a model process. The model process
is one Python process. It loads the model, holds the model lock and uses about
10GB of memory. The model process stays on the machine after the run ends. It
also stays in these cases:

- You cancel the run.
- swamp exits or crashes.
- A signal kills swamp.

The time that the model stays in memory with no image to read is the idle
period. The length of the idle period is the value of `leaveModelLoadedSeconds`.
The idle period starts when the load of the model ends. Each read of an image
starts the idle period again from zero. When the idle period ends, the model
process stops and the memory becomes free. Then no process of the extension
stays on the machine.

A subsequent `extract` uses the model in memory and does not load the model
again. The `modelInMemory` field of its `ocr` resource is true, and `loadMs` is
0. These runs use the model in memory:

- A run from a different swamp process.
- A run from a different instance of the extension.
- A run from a different swamp repository of the same user.
- A run that gives a different value of `leaveModelLoadedSeconds`.
- A run that gives no value of `leaveModelLoadedSeconds`.

The run that loads the model sets the length of the idle period. A subsequent
run does not change the length. Only `stop` makes the memory free before the
idle period ends.

The model in memory reads one image at a time. A run waits for its turn. If you
cancel a run, the model process completes a read that it started.

If a model is in memory and an `extract` asks for a different `model` or
`revision`, the run fails. The model in memory stays. The error says to run
`stop`. Run `stop`, then run the `extract` again.

`extractBatch` does not use a model in memory. If a model is in memory,
`extractBatch` fails and the error says to run `stop`.

While a model is in memory, the log of a run does not show the progress of the
load or of the read. The model process writes its progress to
`~/.cache/qianfan-ocr/serve.log`. If `XDG_CACHE_HOME` is set, the file is below
that directory. The log of the run gives the PID of the model process and the
path of this file.

The model process listens on the socket `model.sock` in the same directory as
the model lock. Some operating systems permit a maximum of approximately 100
characters for the path of a socket. If `XDG_CACHE_HOME` makes the path longer,
the model process does not start and the run fails.

If you update the extension while a model is in memory, the model process of the
old version continues until its idle period ends. Run `stop` after an update.

## extractBatch (deprecated)

`extractBatch` is deprecated, and a future version will not have it. Use
`extract` with [leaveModelLoadedSeconds](#leavemodelloadedseconds). If an
`extract` left a model in memory, `extractBatch` fails and the error says to run
`stop`.

`extractBatch` loads the model one time and reads each image in the list with
it. Then the helper stops. Thus a batch of letters needs one load of the model,
not one load for each letter.

```sh
swamp behavior run ocr extractBatch --input 'items:json=[
  {"imagePath": "scans/page-1.png", "prompt": "Transcribe all the text."},
  {"imagePath": "scans/page-2.png", "prompt": "Transcribe all the text.", "name": "p2"}
]' --input name=scans
```

Each image gets the same `ocr` resource that `extract` writes, here `ocr-page-1`
and `ocr-p2`. Each of these resources has the `loadMs` and the `lockWaitMs` of
the batch.

The batch also writes a `batch` resource. Its name is `batch-` and the `name`
argument. The default for `name` is the time at which the batch started, for
example `batch-2026-11-02T21-53-21-794Z`. swamp keeps the `batch` resource for 7
days. The `batch` resource has these fields:

| Field                   | Description                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `items[].status`        | This field is `ok`, `error` or `notRun`. The items are in the order of the list that you gave. |
| `items[].record`        | This field is the `ocr` resource that this batch wrote. It is null unless the status is `ok`.  |
| `items[].recordVersion` | This field is the version of that `ocr` resource. It is null unless the status is `ok`.        |
| `items[].error`         | This field says why the helper did not read the image.                                         |
| `succeeded`             | This field is the count of the items with the status `ok`.                                     |
| `failed`                | This field is the count of the items with the status `error`.                                  |
| `notRun`                | This field is the count of the items with the status `notRun`.                                 |
| `error`                 | This field says why the helper stopped part way, if it did.                                    |
| `loadMs`                | This field is the time of the one load of the model.                                           |
| `lockWaitMs`            | This field is the time of the wait for the model lock.                                         |
| `totalMs`               | This field is the time of the full batch.                                                      |

Read the results through the `batch` resource. If an image fails, an earlier
`ocr-<name>` resource stays. Thus the latest `ocr-<name>` resource can be from
an older run. `items[].record` and `recordVersion` name the resource that this
batch wrote. A different resource or version is not a result of this batch.

One bad image does not stop the batch. An image file that does not exist, or a
generation that fails, is the `error` of that item. The helper then reads the
other images. If the helper reads no image, the batch succeeds and the log has a
warning.

A batch that stops part way keeps the results that are complete. The helper
reports each image when it reads it. If the operating system kills the helper,
for example for lack of memory, these things occur:

- The images that the helper read keep their `ocr` resources.
- The other items have the status `notRun`.
- The method writes the `batch` resource.
- The method fails.

If the helper fails before it completes one image, the method writes no
resource. It does not write the `batch` resource or the errors for image files
that do not exist. `extract` does the same. This occurs in these cases:

- The model is not installed.
- The helper gets a kill signal while it reads the first image.
- You cancel the run while the helper reads the first image.

A cancel also keeps the results that are complete. When you cancel the swamp
run, the helper stops and the model lock becomes free. The images that the
helper read keep their `ocr` resources. The other items have the status `notRun`
in the `batch` resource, and the run ends cancelled.

The log shows the progress while the batch runs. swamp logs each line that the
helper writes to stderr, for example "item i of n", when the helper writes it.
Some progress bars draw again in the same place, for example "Loading weights"
of the model. Such a progress bar gives one line in the log for each redraw.

A batch holds the model for its full run. Other runs of `extract` or
`extractBatch` that use the same model lock wait until the batch ends, unless
they set `lockTimeoutSeconds`.

Two images must not have the same resource name. Give one of them a `name`, or
the batch fails before the helper starts.

## The model lock and lockTimeoutSeconds

Runs take turns on the model. The lock of swamp permits one run at a time on an
instance. The helper also holds a lock file, which is the model lock. Thus runs
from other instances or repositories wait, and no two copies of the model load
at the same time.

The model lock is the file `$XDG_CACHE_HOME/qianfan-ocr/model.lock`. If
`XDG_CACHE_HOME` is not set, the file is `~/.cache/qianfan-ocr/model.lock`. All
runs of one user take turns, from each instance or repository. A run by a
different user, or with a different `XDG_CACHE_HOME`, does not wait.

A model in memory holds the model lock for as long as it stays. Thus a maximum
of one model is in memory for one model lock. See
[leaveModelLoadedSeconds](#leavemodelloadedseconds).

`extract` and `extractBatch` wait while a different run holds the model lock.
The default wait has no limit. With `--input lockTimeoutSeconds=600`, the wait
stops after ten minutes. The run then fails, and the error identifies the holder
of the model lock.

An `extract` also waits for its turn on a model in memory, while that model
reads an image for a different run. `lockTimeoutSeconds` sets the limit of this
wait also.

When a wait starts, the log shows a message that identifies the holder of the
model lock.

## stop

`stop` stops the process that holds the model lock. It stops these processes:

- A model in memory, which an `extract` with `leaveModelLoadedSeconds` left.
  `stop` makes its memory free immediately.
- A helper that continues to run after its run ended.

If no run gave `leaveModelLoadedSeconds`, the helper stops when the swamp
process that started it is gone, also after `kill -9`. Thus such a helper does
not usually stay.

```sh
swamp behavior run ocr stop
```

`stop` writes a `stop` resource. swamp keeps the `stop` resource for 7 days. It
has these fields:

| Field     | Description                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `found`   | This field is `running`, `stale` or `none`. `running` means that a helper held the model lock. `stale` means that the data about the holder is old. |
| `holder`  | This field has the `pid` of the helper, the `parentPid` of uv, `startedAt`, `command` and `batchId`. For a model in memory, `command` is `serve`.   |
| `stopped` | This field says if the helper is gone now.                                                                                                          |
| `signal`  | This field is `SIGTERM` or `SIGKILL`. It is `SIGKILL` if the helper did not stop in the 10 seconds after `SIGTERM`.                                 |

`stop` stops a helper that a run in a different repository started. All runs of
one user use one model lock, so `stop` stops the helper that holds that lock.

`stop` sends `SIGTERM` to the helper and to its parent uv process. It sends the
signal to the parent only if the command line of the parent also contains
`qianfan_ocr.py`. If the helper is not gone after 10 seconds, `stop` sends
`SIGKILL` to the same processes.

The helper writes its PID to `~/.cache/qianfan-ocr/holder.json`. If
`XDG_CACHE_HOME` is set, the file is below that directory. If a signal kills a
helper, the helper leaves that file. Thus `stop` sends a signal only if the PID
is a live process that runs `qianfan_ocr.py`. If it is not, `stop` reports
`stale` and sends no signal.

Run `stop` on the same instance after swamp stopped. swamp permits one method at
a time on an instance. If a swamp process that held the lock of swamp no longer
runs, the next run frees that lock. If the next run does not free the lock, use
these commands:

```sh
swamp datastore lock status
swamp datastore lock release --force --model @zts/qianfan-ocr/<id>
```

If the swamp process of a run is alive, cancel that run and do not use `stop`.

## What a run does when it fails or stops

This section applies to a run that did not start a model in memory and did not
use one. For a model in memory, see
[leaveModelLoadedSeconds](#leavemodelloadedseconds): the model process stays
when the run fails or stops.

If you cancel a swamp run, uv and the helper stop, and the model lock becomes
free.

swamp holds the stdin of the helper open for the full run. The stdin closes when
swamp exits, when swamp crashes, or when a signal kills swamp. Then the helper
stops immediately and the model lock becomes free.

`extractBatch` sends the list of images on stdin and writes no request file. A
helper that stops because stdin closed leaves `holder.json` if it held the model
lock. Then `stop` reports `stale` until a different helper takes the model lock.

## Arguments

These are the global arguments:

| Argument | Default                                   | Description                                                                              |
| -------- | ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `uvPath` | `uv`                                      | This argument is the uv executable.                                                      |
| `hfHome` | The default is the cache of Hugging Face. | This argument is the directory for the model. The extension gives it to uv as `HF_HOME`. |

`install`, `extract` and `extractBatch` take `model` and `revision`. The default
revision is a commit of `baidu/Qianfan-OCR` that each release pins. Thus one
version of the extension always runs the same weights. To use a different
revision, run `install` with that revision first.

## Notes on the model and the environment

The tokenizer of the model is the tokenizer of Qwen2. The helper loads it with
`fix_mistral_regex=False`. This value stops a warning from transformers, which
incorrectly identifies the model as a Mistral model. The value true breaks the
tokenization.

The output can be different on each device. For the same prompt, MPS, CUDA and
the CPU can give answers with small differences.

The `ocr` resource keeps the prompt and the full answer in the swamp datastore.
If you read a personal document, its personal data stays in the datastore.

A pulled extension gets its own Python environment. uv makes the name of the
Python environment from the path of the script. Thus a pulled copy makes its own
Python environment on the first `install`. A copy that swamp loads from source
has a different Python environment. An update uses the same Python environment
again and installs only the changes.

`uv cache clean` deletes the Python environment. Run `install` to make it again.

`swamp extension pull` gives a warning about binaries. The files in the
`binaries` list are the Python helper, `helper/qianfan_ocr.py`, and its uv lock
file. Read them before you run `install`.

After `install`, `extract` and `extractBatch` do not use the network. `install`
can use the network each time it runs.

## Development

These commands run the tests of the extension:

```sh
~/.swamp/deno/deno test --no-config --allow-all
uv run --no-project --with pytest --with 'huggingface-hub>=2.4.0' \
  pytest -p no:cacheprovider helper/tests
```

These tests need no torch and no model. After a change to the dependencies of
the helper, run `uv lock --script helper/qianfan_ocr.py` to make the lock file
again.

This command runs the end-to-end tests of `leaveModelLoadedSeconds`. The first
command does not run them:

```sh
~/.swamp/deno/deno test --no-config --allow-all e2e/leave_model_loaded_e2e.ts
```

The end-to-end tests use the real model and real `swamp` processes. They need
`swamp` and uv on `PATH`, about 10GB of free memory and some minutes. They load
the model on the machine and use its model lock. If a different run holds the
model lock, they do not start. They make two swamp repositories for the test,
and they remove them from the workspaces list of swamp when they end.
