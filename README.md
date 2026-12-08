# Sunlit Waters

Two goldfish swim in an open glass bowl. Drag it across the table and stop short: the water keeps moving, and the bright lines under the glass move with it.

**[Open the interactive demo](https://sunlit-waters.pages.dev/)** · [How it works (中文)](docs/how-it-works.zh-CN.md)

[![Morning light passing through a round fishbowl onto a wooden table](docs/preview.png)](https://sunlit-waters.pages.dev/)

## Try it

| Gesture or control | What it does |
| --- | --- |
| Drag the tabletop | Orbit the scene without moving the bowl. |
| Drag the glass, then stop or reverse | The bowl moves across the table; the water lags, rebounds and settles. |
| Scroll over the scene | Spin the bowl and let it coast. |
| Tap the bowl / **Add a drop** | Make a ripple / release a falling drop. |
| **Window light** | Move the sun from morning to evening and follow the shadow and caustics. |
| **Change view** / **Pause** | Cycle through three camera positions / pause or resume the animation. |

## Run locally

Download the repository or clone it. In its root directory, run:

```sh
node serve.mjs
```

Open **http://127.0.0.1:8327/** in a WebGL 2 browser. No install, API key or build step is needed. Serve the files over HTTP rather than opening the HTML directly: the scene fetches a binary animation atlas. To host elsewhere, copy `index.html`, `style.css`, `bowl.js`, `water-motion.js`, `assets/` and `LICENSE` to a static host.

## Inside the bowl

- **Glass and light** (`bowl.js`): the renderer traces rays through the curved glass and water. A separate pass projects refracted sunlight onto the tabletop. Turning the camera and moving the light are different operations.
- **Water** (`water-motion.js`, `bowl.js`): acceleration disturbs the surface, while returning waves and fish wakes keep the water moving after a drag. This is a real-time surface model, not a full 3D fluid simulation.
- **Goldfish** (`assets/`): two instances use the same baked swim clip, with distinct sizes, swim phases and pigment maps. Refracted camera rays intersect their animated meshes beneath the water.

## Optional asset rebuild

Only needed to edit the fish, not to play the demo. Download Picasty's **Goldfish_Variety 3** (see [asset credits](assets/CREDITS.md)) as the converted GLB with 1K textures, then place it at `assets/goldfish_variety_3.glb`. With Node.js and Python available, run:

```sh
npm install --no-save --package-lock=false three@0.180.0
node bake-fish.mjs
python -m pip install numpy Pillow
python bake-sarasa.py
```

## Credits and licenses

The glass and sunlight renderer is adapted from [GlassLight by Aurelien / Lumaris](https://github.com/Aureliengmz/glasslight). The code is distributed under the [MIT license](LICENSE). The goldfish model, textures and derived animation data are credited separately to **Picasty**, under **CC BY 4.0**. See [asset credits, original model and modifications](assets/CREDITS.md).
