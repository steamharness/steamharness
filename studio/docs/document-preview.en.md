# File Previews

Opening a PDF, DOCX, PPTX, XLSX or image in Explorer displays a read-only preview in a Studio editor tab, including HEIC / HEIF images. Controls follow the current VS Code theme and display language. No extra preview extension is required.

Open previews update when their source files change, including atomic saves, deletion and recreation, and changes to background tabs. Refreshes retain zoom, scroll position, the current slide and selected worksheet. Split editors are supported. Read failures display an error while retaining the current content; the refresh button retries the read.

PDF previews support page navigation, zoom, selectable text and password-protected documents. DOCX retains pagination and document styles. PPTX fits and centers each slide in the preview area, with a border and themed background, slide navigation and a toolbar button to copy its text. XLSX displays visible worksheets, formatted cells and merged cells; text can be selected and copied. It never evaluates formulas or writes to the source file. Images provide zoom and fit-to-width controls.

LaTeX preview is optional. Without the extension, `.tex` and `.latex` files open as source text by default. In Studio builds with Store access, go to **Settings → Editor → File previews** and click **Install** next to **SteamHarness LaTeX Preview**. You can also install the VSIX manually. Reload Studio if prompted, then reopen the file.

The extension compiles a complete document locally with XeTeX and displays the PDF with page navigation, zoom and selectable text. KaTeX renders standalone formulas. To edit the source, select **Text Editor** from **Reopen Editor With** in the tab context menu.

LaTeX Preview 0.2.0 includes IEEEtran, CTeX, Fandol fonts and common math packages. When a file is missing, the extension looks it up in its TeX Live index. In a trusted workspace, the extension downloads the corresponding package from a mirror, verifies and caches it, then retries compilation. The mirror receives only package requests. Document contents and paths stay local.

Bundled and cached packages work offline. To turn off automatic downloads, search Settings for `steamharness.latexPreview.downloadPackages` and clear the checkbox. Restricted Mode always disables downloads.

If compilation fails, the last successful preview stays visible. After a failed download, check your connection and click **Refresh Preview**. If the error names a `.cls` or `.sty` file, the line number refers to that class or package. Saving the source retries compilation.

The compiler reads only the open document. It cannot run external commands and writes no PDF or auxiliary files beside the source. If your project needs other source files, external images, system fonts, dependencies outside the index or a different engine, build it with your own toolchain and open the PDF.

Previews work with ordinary folders and Workflow projects through VS Code's file system API, including remote and virtual workspaces that provide file reads and change notifications. Limits are 50 MB per document, 200 KB for LaTeX, 20,000 rows / 200 columns / 200,000 cells per worksheet, and 64 million pixels for HEIC / HEIF. Convert legacy `.doc`, `.ppt` and `.xls` files to their Office Open XML counterparts first.

Libraries, fonts, the PDF worker, character maps and WebAssembly resources are bundled with the extension and loaded by format. No external preview service receives document content. See [preview libraries and licenses](document-preview-licenses.md).

## Validation

Run daily checks in the background with `npm run check` and `npm run build:extension`. After committing and pushing, run full tests on GitLab's `linux` runner under Xvfb:

```sh
glab ci run --branch <target-branch> --variables STUDIO_FULL_TESTS:1
```

Set `STUDIO_TEST_PREVIEW_FILES` on the runner to a folder containing PDF, DOCX, PPTX, XLSX and HEIC files. To test LaTeX, include a `.tex` sample and set `STUDIO_TEST_LATEX_VSIX` to the extension package path. Tests modify copies of the samples and use a separate user data directory. Do not launch real Electron regressions on the local desktop while it is in use.

Run Simplified Chinese and English regressions separately in the remote Xvfb environment:

```sh
STUDIO_TEST_UI_LANGUAGE=zh-cn npm run test:document-preview-ui
STUDIO_TEST_UI_LANGUAGE=en npm run test:document-preview-ui
```

Screenshots and verification results are written to `.studio/document-preview/<language>/` and saved as CI artifacts by full tests.
