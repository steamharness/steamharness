# SteamHarness Studio Icon

This folder contains the shared SteamHarness Studio brand artwork for the selected Vortex Core design.

- `steamharness-icon.svg` and the size-suffixed PNG files are the full-color application icon, with its deep-space rounded tile.
- `steamharness-icon-mark.svg` is the transparent full-color six-blade mark for headers, titles and surfaces that already provide a container.
- `steamharness-icon-template.svg` is its single-color `currentColor` variant for menu bars, trays and compact controls.
- `steamharness-tray-template-18.png` and `steamharness-tray-template-36.png` are alpha-only raster masks for the tray. The macOS menu bar tints the 36 px mask with its native template color.
- `steamharness-icon-preview.svg` and `steamharness-icon-preview.png` show the shared variants together.

Keep the six curved blades and central hub intact. Use the transparent mark beside a visible product name, so the artwork can remain decorative to assistive technology. Give the icon an accessible label when it is the only way a control is identified. Preserve at least 3:1 contrast for meaningful icons.

## Derived copies

- Documentation site: the derived header logos and favicon under [`docs/images/brand/`](../../images/brand/).
- Studio desktop and Web resources are generated in the same source change and pinned in the public repository.
- Server Web, auth mail and Store copies in the private workspace come from this same artwork. Update their copies together and run their asset checks.
