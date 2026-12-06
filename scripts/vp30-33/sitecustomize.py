"""Capture the requests consumed by the native MapScene service during VP-31."""

import json
import os
from pathlib import Path
import sys


if Path(sys.argv[0]).name == "studio_render.py" and os.getenv("VP31_RENDER_LOG"):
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
                        print(json.dumps(request), file=log)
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
                    fields = ('id', 'path', 'width', 'height', 'renderPath')
                    record = {key: response[key] for key in fields if key in response}
                    with open(os.environ['VP31_RENDER_LOG'] + '.responses', 'a', encoding='utf-8') as log:
                        print(json.dumps(record), file=log)
            return self.stream.write(text)

    sys.stdout = ObservedOutput(sys.stdout)
