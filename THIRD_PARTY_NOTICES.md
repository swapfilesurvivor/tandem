# Third-party notices

## ego-browser agent harness (sdk/index.js, sdk/guide/SKILL.md, skill/tandem-browser/references/clearing-state.md)

Tandem bundles the open-source agent harness from https://github.com/citrolabs/ego-lite (package/ego-browser), built from source. Changes: the usage guide is renamed for the `tandem-browser` command, and `runtimeInstanceId()` reads the browser's pid from `TANDEM_BROWSER_PID` (see scripts/build-sdk.mjs). Tandem is not affiliated with CitroLabs or ego lite.

```
MIT License

Copyright (c) 2026 CitroLabs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Electron and Chromium

The AppImage contains Electron (MIT) and Chromium, whose licenses ship inside the package as LICENSES.chromium.html.
