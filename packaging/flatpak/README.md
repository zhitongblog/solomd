# SoloMD Flatpak / Flathub Packaging (#266)

This directory contains the Flatpak manifest, desktop entry, and AppStream metadata for publishing **SoloMD** (`app.solomd.SoloMD`) as a standalone `.flatpak` bundle and on [Flathub](https://flathub.org/).

## Install a Standalone `.flatpak` Release Bundle

```bash
flatpak install --user SoloMD_<version>_x86_64.flatpak
flatpak run app.solomd.SoloMD
```

## Build Locally (Linux)

```bash
# Requires flatpak, flatpak-builder, and org.gnome.Platform//47 + org.gnome.Sdk//47
./scripts/build-flatpak.sh --deb path/to/SoloMD_5.4.5_amd64.deb
```

## Submit / Update on Flathub (`flathub/flathub`)

1. Refresh the manifest & AppStream metadata for a published tag:
   ```bash
   ./scripts/build-flatpak.sh --update-manifest 5.4.5
   ```
2. Validate with Flathub's linter:
   ```bash
   flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest packaging/flatpak/app.solomd.SoloMD.yml
   ```
3. Fork `https://github.com/flathub/flathub`, checkout the `new-pr` branch, copy the 3 files in `packaging/flatpak/` (`app.solomd.SoloMD.yml`, `app.solomd.SoloMD.desktop`, `app.solomd.SoloMD.metainfo.xml`), and open a Pull Request titled `Add app.solomd.SoloMD`.
