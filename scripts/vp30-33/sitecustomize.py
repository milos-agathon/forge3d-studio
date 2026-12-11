"""Capture the requests consumed by the native MapScene service during VP-31."""

import faulthandler
import json
import os
from pathlib import Path
import sys
import time


if Path(sys.argv[0]).name == "studio_render.py" and os.getenv("VP31_RENDER_LOG"):
    stack_file = None
    stack_after = os.getenv("FORGE3D_VP32_STACK_AFTER")
    if stack_after:
        stack_file = open(os.environ["VP31_RENDER_LOG"] + ".stacks", "a", encoding="utf-8")

    class ObservedInput:
        def __init__(self, stream):
            self.stream = stream

        def readline(self):
            return self.stream.readline()

        def __iter__(self):
            for line in self.stream:
                try:
                    request = json.loads(line)
                except ValueError:
                    request = {}
                if "camera" in request:
                    with open(os.environ["VP31_RENDER_LOG"], "a", encoding="utf-8") as log:
                        print(json.dumps({**request, "_qualificationRequestNs": time.time_ns()}), file=log)
                    if stack_file:
                        print(json.dumps({"id": request.get("id"), "cwd": os.getcwd(),
                                          "temp": os.getenv("TEMP"), "backend": os.getenv("WGPU_BACKENDS")}),
                              file=stack_file, flush=True)
                        faulthandler.dump_traceback_later(float(stack_after), file=stack_file)
                yield line

    sys.stdin = ObservedInput(sys.stdin)

    class ObservedOutput:
        def __init__(self, stream):
            self.stream = stream

        def __getattr__(self, name):
            return getattr(self.stream, name)

        def write(self, text):
            if text.startswith('{'):
                try:
                    response = json.loads(text)
                except ValueError:
                    response = {}
                if 'renderPath' in response:
                    if stack_file:
                        faulthandler.cancel_dump_traceback_later()
                    fields = ('id', 'path', 'width', 'height', 'renderPath')
                    record = {key: response[key] for key in fields if key in response}
                    record["_qualificationReplyNs"] = time.time_ns()
                    with open(os.environ['VP31_RENDER_LOG'] + '.responses', 'a', encoding='utf-8') as log:
                        print(json.dumps(record), file=log)
            return self.stream.write(text)

    sys.stdout = ObservedOutput(sys.stdout)
