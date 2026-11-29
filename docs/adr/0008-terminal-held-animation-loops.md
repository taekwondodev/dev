# ADR 0008: Hold settled animation loops in the terminal as Kitty frames

The strips of the sweep and the quit draw every frame from a pure function of a scene and a time on a deadline-paced 60 Hz clock. While a scene changes, dev places one Kitty image per strip width and streams only the changed rectangle into frame 1 in place (`a=f,r=1,X=1`). Once the scene has settled into a loop, dev encodes that loop once as incremental animation frames and from then on only names the frame to show inside synchronized output (`CSI ? 2026 h/l`). Rex (`0.1.0-preview.37`, server `0.1.0-preview.25`) and Pi `1.7.0` fullscreen (`TuiAltScreen`) are the runtime this is tuned to.

## Why this shape

- **Host-named frames (`a=a,c=<frame>`) over terminal-run loops (`a=a,s=3`)**: Naming each frame from a deadline-paced 60 Hz clock sends ~1.8 KiB/s while keeping dev's clock exact: the loop continues seamlessly from the preceding transition, requires no integer-millisecond frame gap, and keeps the status label beside the strip in step with the image.
- **In-place delta transitions (`a=f,r=1,X=1`)**: Transitions edit frame 1 of the active strip image with only the bounding rectangle of changed pixels, reusing one scratch canvas and ping-pong RGBA buffers instead of allocating, uploading, and deleting a full-strip image every tick.
- **Direct compressed payloads (`t=d,o=z`)**: Rex Server rewrites file and shared-memory mediums (`t=f`, `t=t`, `t=s`) back into direct inline Kitty APC chunks before forwarding to the client, so direct zlib level-1 payloads avoid extra syscalls and server-side rewriting.
- **Fast exit**: Sweeps that finish before the 150 ms indicator delay skip opening, settling, holding, and fading the strip altogether and print only the receipt ([#394](https://github.com/taekwondodev/dev/issues/394)). Strips that do open hold briefly (80 ms) and fade out in 90 ms.

## Adding or changing an animation

1. Draw it as `draw(canvas, scene, t)` in `src/quit-scene.ts`. A frame may depend only on the scene and the time, because the frames of a loop are drawn before the time they are shown.
2. Give the scene an `end(scene)`: the time after which no spring, slide or fade is still running.
3. Give it a `period(scene)`: the length of the loop the settled scene repeats with, and `0` when it stands still. Build it with `loopOf` from the period of every motion still running. The periods must combine into a loop of at most 2000 ms. Otherwise `loopOf` returns `undefined` and the scene keeps streaming in-place deltas. When two motions run together, choose periods that divide each other.
4. Keep a scene immutable and replace the object only when its content changes. The scene object identifies the loop the terminal holds, so a new object sends the loop again.
5. Run it through `loopPlayer` in `src/quit-animation.ts`, as the sweep and the release strip do. It streams in-place deltas until `end`, warms the loop four frames per tick using ping-pong RGBA buffers while streaming continues so the switch stays inside the 16.67 ms frame budget, then uploads the loop and names frames on a deadline-paced 60 Hz clock.
6. Add a claim that the pixels at `end + x` equal those at `end + x + period`, as `tests/workspace/quit-scene-check.ts` does. A scene that does not repeat exactly jumps once per loop.
7. Verify it in Rex. Every transition and settled loop must run smoothly at 60 Hz and leave zero images behind on exit.

## When a loop is too large for one image

Rex keeps every frame as a full bitmap of the image and enforces a 128 MiB per-terminal storage limit across all images (see [Limits to design around](#limits-to-design-around)). A quit strip stays far below it; a scene as wide as the terminal does not.

Hold such a scene as layers. `dev-hush` does this for its working scene in `lib/working-scene.ts`:

- **Registered backdrop**: What stands still is one opaque PNG (`level = 1`) placed through Pi's `renderImage()`. Registering the backdrop with Pi lets `TuiAltScreen` reuse 34-byte `a=p` placements on row shifts and overlays, and guarantees `hadUploadedKittyImages` is true so Pi skips `CSI 2 J` on fullscreen redraws.
- **Layered, staggered actor sprites**: Each moving actor is a small transparent image whose frames are its poses (12 poses/s over the 20 s loop), staggered across ticks so two actors never rasterize on the same 16.67 ms tick. Each pose is rasterized (`Math.sqrt` SDFs, no `Math.hypot`), compressed once with zlib level 1, and cached in memory; after one loop nothing is rasterized or uploaded again.
- **Shared terminal budget**: Backdrop plus all actor sprites share one 96 MiB storage budget against Rex's 128 MiB per-terminal cap, scaling `ticksPerPose` uniformly for large cell sizes so one actor can never evict another actor or the backdrop.
- **Synchronized 60 Hz motion**: Every tick names an actor's frame when its pose changes (`a=a`) and places each actor relative to the backdrop (`a=p` with `P`, `H`, `X`), wrapped in synchronized output (`CSI ? 2026 h/l`) on a deadline-paced 60 Hz timer.
- **Hot retention across turns**: In fullscreen TUI (`isViewportTUI`), hiding the widget between turns deletes placements only (`a=d,d=i`), keeping the backdrop and actor frames hot in Rex so the next turn resumes with zero pixel uploads and zero raster CPU. If Pi clears or evicts `uploadedKittyImages` (for example after suspend or external editor), actors re-upload from the in-memory compressed cache with zero raster or zlib cost. Main-screen TUIs free image data (`d=I`) on hide and full redraw and likewise re-upload from the compressed cache.
- **Event-driven background color**: The terminal background is queried once via `queryTerminalColors()` and refreshed only when `onTerminalColorSchemeChange()` fires.

## Protocol use

- **Strip initial frame**: `a=T,f=32,o=z,s,v,i=<id>,p=1,c,r,C=1,q=2` inside `CSI ? 2026 h/l`.
- **Streamed transition update**: `a=f,f=32,o=z,i=<id>,r=1,x,y,s,v,X=1,q=2` edits frame 1 in place with only the changed rectangle; continuation chunks repeat `a=f,`.
- **Loop frames**: `a=f,f=32,o=z,i=<id>,c=<previous frame>,x,y,s,v,X=1,q=2` builds frame `N` from frame `N - 1`. Frame numbers start at 1.
- **Frame selection**: `a=a,i=<id>,c=<frame>,q=2` wrapped with any label update in `CSI ? 2026 h/l`.
- **Cleanup**: A strip replacement or exit deletes replaced/active images with `a=d,d=I,i=<id>,q=2`. Every way out of a strip leaves zero images: the strip checks assert that deleted IDs equal placed IDs.

Layered scenes add four uses, verified in Rex:

- `a=t` transmits an actor image without placing it, and `a=f` adds frames to it before any placement exists.
- `a=f` without `c` starts from a transparent canvas, so a pose sends only its covered bounding rectangle (`x,y,s,v`).
- `a=p,i=<id>,p=1,P=<backdrop>,H=<cells>,X=<pixels>,r=<rows>,z=<layer>,C=1,q=2` places and moves an actor relative to the backdrop without moving the cursor. When the backdrop's placements are removed (`a=d,d=a`), relative placements go with them and the next tick restores them.
- `a=d,d=i,i=<id>,q=2` removes placements while retaining image data and animation frames in Rex for instant reuse on the next working period; `a=d,d=I` (and Pi's exit `a=d,d=A`) frees the stored bytes.

## Limits to design around

- Rex does not answer Kitty feature queries (`a=q` with `e=`); it replies `EINVAL: dimensions required`, so support cannot be probed.
- A block that Rex creates for a command answers the cell-size query (`CSI 16 t`) with 8×16 px until the client lays the block out; an existing block answers its real pixel size.
- A terminal that shows Kitty images without animation-frame support shows a settled loop frozen. This is accepted: dev does not probe for frame support.
- Rex (`libghostty 1.0.3-dev+c50ec0bb5`) stores every frame as the full `width × height × 4` RGBA bitmap regardless of the uploaded rectangle and enforces a **128 MiB per-terminal** total storage limit across all images, evicting other images before answering `ENOSPC: animation frame storage full`. Naming a missing frame is ignored without a reply. Budget all simultaneously held images together below 128 MiB (96 MiB combined in `dev-hush`).
- Erasing the display (`CSI 2 J`) frees every image in Rex, data included, while `a=d,d=a` and `a=d,d=i` remove only placements. After `CSI 2 J`, `a=p`, `a=a`, and `a=f` reply `ENOENT: image not found`. Pi `1.7.0` fullscreen (`TuiAltScreen`) skips `CSI 2 J` and uses `a=d,d=a` on full redraws whenever at least one Kitty image is registered through `renderImage()`; main-screen mode (`TuiMainScreen`) still erases with `CSI 2 J` on full redraws.
- Rex Server rewrites file and shared-memory mediums (`t=f`, `t=t`, `t=s`) into direct `t=d` inline chunks before forwarding to the client, so direct compressed transmission (`t=d,o=z`) is the lowest-overhead transport on Rex.

Read this record before adding an animation to a strip, changing a period, changing how strip frames reach the terminal, or holding any other animation in the terminal.
