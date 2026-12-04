# Epikrise

Epikrise is a local-only desktop drafting aid. It turns clinical material that you supply (text, documents, images and web pages) into a structured draft for review and manual use in your clinic information system.

Epikrise does not anonymize input. Remove identifying details before use. It is a drafting aid, not a medical device and not a diagnostic tool. The responsible clinician must review every generated text before use.

## Download

Installers and release notes are published on [GitHub Releases](https://github.com/jerney-nexus/epikrise/releases).

## System requirements

- **macOS:** macOS 11 (Big Sur) or newer on Apple Silicon or Intel. Intel runtime support is not yet verified.
- **Linux:** An amd64 (x86-64) or arm64 desktop distribution with GTK and WebKitGTK support. Debian/Ubuntu and Fedora/RHEL-compatible packages are available for amd64 and arm64.
- **Windows:** Windows 10 or newer on x64 or ARM64. The `-offline.exe` NSIS installer includes the full WebView2 runtime. The `-bootstrapper.exe` installer requires an internet connection to install WebView2 if it is not already present.

See the [installer guide](https://github.com/jerney-nexus/epikrise/wiki/Installers) for package types and platform-specific build details.

## Privacy

- No hosted backend, telemetry or account. Input is processed on your device, except for requests sent to the model endpoint you configure.
- Case content is held in memory and is not saved as history.
- API keys are stored in the operating system keychain.

The full privacy policy is available in [English](https://epikrise.jerney.nexus/privacy-policy/en/), [Deutsch](https://epikrise.jerney.nexus/privacy-policy/de/), [Français](https://epikrise.jerney.nexus/privacy-policy/fr/), [Italiano](https://epikrise.jerney.nexus/privacy-policy/it/) and [Español](https://epikrise.jerney.nexus/privacy-policy/es/).

## Project

- [Source code, issues and documentation](https://github.com/jerney-nexus/epikrise)
- [User guide](https://github.com/jerney-nexus/epikrise/wiki/User-Guide)
- [Feedback and discussions](https://github.com/jerney-nexus/epikrise/discussions)
- [Sponsor the project](https://buymeacoffee.com/jerney.nexus)
