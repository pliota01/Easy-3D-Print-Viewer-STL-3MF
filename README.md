# Easy 3D Print Viewer: STL & 3MF

Click an `.stl` or `.3mf` file and see it. Move the objects of a 3MF project around and save. There is nothing to set up.

**For both formats**

- **Reloads by itself** when the file is exported again, and keeps your view.
- **Size, volume, surface and solid weight** in the panel. Click the size to copy it, click `mm` to switch to inches.
- **Mesh check**: says whether the model is watertight and can show the open edges.
- **Measure** with snapping to corners and edges.
- **Cut open** along X, Y or Z with a slider.
- **Pictures**: copy or save the view with a transparent background.
- **Git**: comparing two versions shows both side by side, and they turn together.
- Works offline. Files never leave your computer.

**3MF**

- **Projects from Bambu Studio, OrcaSlicer and PrusaSlicer**: objects, parts, plates, filament colors and multi-color painting.
- **Move, turn and arrange objects**, also between plates, with undo, and save the file.
- **Object list**: hide, isolate (Alt+click the eye) or select parts. Click a model once for the object, again for the part.
- **Export as STL** in millimetres. Hidden parts are left out.

**STL**

- Reads binary and text STL, colored STL, files with several solids, and most damaged files.

## Using it

| | |
|---|---|
| Turn | Drag, or the arrow keys |
| Move | Right-drag, or Shift+drag |
| Zoom to the pointer | Scroll or pinch |
| Center on a point | Double-click it |
| Fit to window | `F` |
| Angled, front, back, left, right, top, bottom | `0` to `6`, or click the cube |
| Next appearance (shaded, edges, triangles, wireframe, X-ray) | `W` |
| Grid, dimensions, information panel | `G`, `D`, `I` |
| Measure between two points | `M` |
| Cut the model open | `C` |
| Perspective on or off, Y axis up | `P`, `U` |
| All shortcuts | `?` |
| Hide the selection, or show everything again | `H` |

Your choices (color, appearance, grid, units and so on) are remembered for every file.

## Moving objects (3MF)

Press `E` or the arrows button in the toolbar. The plates of your printer appear if the project names one.

| | |
|---|---|
| Move | Drag an object. Hold Shift to keep it straight |
| Turn | Drag the round handle in steps of 5°. Hold Shift for any angle |
| Select more | Shift+click, then move or turn them together |
| Exact values | Type them in the bar, or use the arrow keys (1 mm, with Shift 10 mm) |
| Tip over | Choose X or Y next to "Turn" |
| Stand it on the plate | "Drop to plate" |
| Spread everything out | "Arrange all" or `A`. Objects keep their angles and stay on their plate |
| Turn by 90° | `R`, with Shift the other way |
| Undo, redo, save | As everywhere in VS Code |

- Only the positions in the file change. Meshes, colors, painting, settings and previews are copied exactly.
- Nothing is written until you save, unless VS Code's Auto Save is on.
- If another program changed the file in the meantime, its objects are never overwritten.
- After moving things in a project that was already sliced, slice it again.
- A prime tower is not shown. Overlap warnings compare outlines seen from above, so an object inside a ring is reported too. Your slicer has the last word.
- Whole objects can be moved, not single parts inside one. Files that do not say where their objects stand can only be viewed.

## Good to know about 3MF

- Modifiers, negative volumes and supports are shown see-through and are not counted in the size, volume and weight.
- Colors, materials, textures and beam lattices from the 3MF standard are supported. Beam lattices are drawn as simple rods.
- Files that contain only sliced G-code have no model to show. You get their preview picture instead.

## Settings

- `easy3dViewer.upAxis`: `Z` (default) or `Y`.
- `easy3dViewer.fileUnit`: STL files do not store a unit. `mm` is assumed; you can also change it per file in the panel.

To use another viewer for one of the formats, right-click a file, choose **Open With...** and then **Configure default editor**.
