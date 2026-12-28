# @zts/qianfan-ocr

This extension runs [Qianfan-OCR][model], a vision-language model, on your
machine. The name of the model on Hugging Face is `baidu/Qianfan-OCR`. You give
an image and a prompt, and the model gives the answer. The prompt sets the task:

- The model can give a transcript of a page.
- The model can give the fields of an invoice.
- The model can answer a question about a screenshot.

A Python helper that [uv][uv] runs holds the model. After `install`, `extract`
and `extractBatch` do not use the network.

[model]: https://huggingface.co/baidu/Qianfan-OCR
[uv]: https://docs.astral.sh/uv/

## Requirements

- The machine must have macOS on Apple silicon, or Linux on x86_64 or aarch64.
  Windows and Intel Macs do not work.
- uv must be on `PATH`.
- `install` downloads about 10GB, or about 13GB on Linux x86_64.
- The load of the model uses about 10GB of memory.

For the sizes on disk, see the [reference](REFERENCE.md#requirements-in-detail).

## Install

```sh
swamp extension pull @zts/qianfan-ocr
swamp behavior create @zts/qianfan-ocr ocr
swamp behavior run ocr install
```

`swamp extension pull` gives a warning about binaries. The binaries are
`helper/qianfan_ocr.py` and its uv lock file. Read them before you run
`install`.

`install` makes the Python environment of the helper and downloads the model.
`install` does not do again the work that is complete, so it is safe to run it
again. Run `install` again after each `swamp extension update`.

## Read an image

Replace `scans/page-1.png`, and each other image path in this section, with the
path of an image of your own. A relative `imagePath` is relative to the swamp
repository.

```sh
swamp behavior run ocr extract \
  --input imagePath=scans/page-1.png \
  --input 'prompt=Transcribe all the text in this image.'
```

This run took about 50 seconds on the Mac of the author. `extract` writes an
`ocr` resource. The name of the resource is `ocr-` and the stem of the image
file, here `ocr-page-1`. To see the answer, run this command with the name of
your resource:

```sh
swamp data query 'behavior("ocr") && name == "ocr-page-1"' --select content
```

The resource has these fields and others:

- `rawOutput` is the answer of the model.
- `parsed` is the JSON object in the answer, if there is one.
- `parsedOk` says if `parsed` has a value.

The `name` argument sets the name of the resource. This command writes the
resource `ocr-invoice-0042`:

```sh
swamp behavior run ocr extract \
  --input imagePath=/tmp/invoice.png \
  --input 'prompt=Return JSON with keys "supplier", "invoice_number" and "total".' \
  --input name=invoice-0042
```

`extract` never downloads. If `extract` fails and the message says to run
`install`, run `install`.

The `ocr` resource keeps the prompt and the full answer in the swamp datastore.
If you read a personal document, its personal data stays in the datastore.

## Keep the model in memory

The load of the model takes most of the time of an `extract`. To read many
images in separate runs with one load of the model, give
`leaveModelLoadedSeconds` to `extract`:

```sh
swamp behavior run ocr extract \
  --input imagePath=scans/page-1.png \
  --input 'prompt=Transcribe all the text in this image.' \
  --input leaveModelLoadedSeconds=120
```

The value is a number of seconds. The default is 0. With a value more than 0,
the model stays in memory after the run ends. A subsequent `extract` on the same
machine uses the model in memory and does not load the model again. The
`modelInMemory` field of its `ocr` resource is then true.

A run with a value more than 0 leaves a process on the machine. The process
holds the model and uses about 10GB of memory. It stays if you cancel the run,
and it stays if swamp stops. The process stops when that number of seconds go by
after the last read of an image. To stop the process immediately, run `stop`:

```sh
swamp behavior run ocr stop
```

For all the rules, see
[leaveModelLoadedSeconds](REFERENCE.md#leavemodelloadedseconds).

## More in the reference

[REFERENCE.md](REFERENCE.md) is the reference for the extension. It has these
sections:

- [leaveModelLoadedSeconds](REFERENCE.md#leavemodelloadedseconds) keeps the
  model in memory between runs of `extract`.
- [extractBatch](REFERENCE.md#extractbatch-deprecated) reads many images with
  one load of the model. `extractBatch` is deprecated.
- [The model lock and lockTimeoutSeconds](REFERENCE.md#the-model-lock-and-locktimeoutseconds)
  sets a limit on the wait for the model.
- [stop](REFERENCE.md#stop) stops a model in memory, or a helper that continues
  to run.
- [Arguments](REFERENCE.md#arguments) gives the global arguments, and the
  section of each method gives all the fields of its resource.
- [What a run does when it fails or stops](REFERENCE.md#what-a-run-does-when-it-fails-or-stops)
  tells you what the extension does in those cases.
- [Requirements in detail](REFERENCE.md#requirements-in-detail),
  [install](REFERENCE.md#install) and [extract](REFERENCE.md#extract) give the
  recorded sizes and times.
- [Development](REFERENCE.md#development) holds the commands for the tests of
  the extension, which use `deno test` and `pytest`.

## License

The license of this extension is MIT. The text of the license is in
[LICENSE.txt](LICENSE.txt). Qianfan-OCR has its own license, which the
[model card][model] gives.
