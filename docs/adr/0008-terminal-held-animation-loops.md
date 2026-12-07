# ADR 0008: Hold settled animation loops in the terminal as Kitty frames

Tuned to Rex (`0.1.0-preview.37`, server `0.1.0-preview.25`) and Pi `1.7.0` fullscreen (`TuiAltScreen`). Applies to sweep, release, orb quit, and orb start strips ([#328](https://github.com/taekwondodev/dev/pull/328)).

## Design rationale

- **Host-named frames (`a=a,c=<frame>`) over terminal-run loops (`a=a,s=3`):** Sends ~1.8 KiB/s on a deadline-paced 60 Hz clock while continuing seamlessly from the transition without integer-millisecond frame gaps and keeping the adjacent status label synchronized.
- **In-place delta transitions (`a=f,r=1,X=1`):** Edits frame 1 with only the changed bounding rectangle instead of uploading and deleting a full-strip image every tick.
- **Direct compressed payloads (`t=d,o=z`):** Rex Server rewrites file and shm mediums (`t=f`, `t=t`, `t=s`) back into inline `t=d` chunks before forwarding, so direct zlib level-1 payloads avoid extra syscalls and server rewriting.
- **Fast exit:** Sweeps finishing within 150 ms skip the strip and print only the receipt ([#394](https://github.com/taekwondodev/dev/issues/394)).
- **Immutable scene identity & loop cap:** `loopPlayer` identifies a held loop by scene object identity; replace the scene object only when content changes, and choose mutually divisible settled motion periods combining to at most 2000 ms (otherwise `loopOf` falls back to delta streaming). Verify transitions and settled loops visually in Rex (zero leaked images on exit).

## External terminal limits to design around

- Rex rejects Kitty feature queries (`a=q` with `e=`) with `EINVAL: dimensions required`, so animation support cannot be probed; non-animation Kitty terminals display a settled loop frozen (accepted).
- A newly created Rex command block answers `CSI 16 t` with `8×16` px until laid out; an existing block answers its real pixel size.
- Rex (`libghostty 1.0.3-dev+c50ec0bb5`) stores every frame as a full `width × height × 4` RGBA bitmap regardless of uploaded rect and enforces a **128 MiB per-terminal** cap across all images (evicting images before returning `ENOSPC`). Full-width animations (such as external `dev-hush`) must therefore use layered actor sprites with a shared memory budget below 128 MiB.
- `CSI 2 J` frees all Rex image data, whereas `a=d,d=a` and `a=d,d=i` drop only placements. Pi `TuiAltScreen` skips `CSI 2 J` on full redraw when an image is registered via `renderImage()`; `TuiMainScreen` still erases with `CSI 2 J`.
