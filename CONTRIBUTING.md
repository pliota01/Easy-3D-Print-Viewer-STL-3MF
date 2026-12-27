# Contributing

```bash
npm install
npm test
npm run package
```

`npm run package` writes the `.vsix` file to this folder. To try it, open the Extensions view in VS Code, choose `...` > **Install from VSIX...** and pick it.

| | |
|---|---|
| `src/host` | Extension side: opens files, watches them, saves exports. `editor.ts` adds undo and saving for 3MF |
| `src/webview` | The viewer page: 3D scene, camera, panel, toolbar. `mover.ts` and `packing.ts` move and arrange objects |
| `src/worker` | File parsers and mesh check, run in the background |
| `src/package` | Writes moved objects back into a 3MF file without touching the rest |
| `test` | Tests for parsing, arranging and saving |
