"""Build the private macOS test kit wherever the developer has opted in."""

import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zipfile import ZipFile, ZIP_STORED


CONFIG = Path.home() / 'Library/Application Support/app.yadlo.wokshop/workshop-test-export.json'
SAMPLES = Path(__file__).resolve().parent / 'samples'
KIT_NAME = 'yadlos workshop - test kit'
INSTALLER_NAME = 'Install Yadlos Workshop.pkg'
APP_NAME = "Yadlo's Workshop.app"
SHORTCUT_NAME = "Yadlo's Workshop (Test Kit).app"
APP_PATH = Path('Applications/Yadlos Workshop Test Kit') / APP_NAME
MEDIA_PATH = Path('Library/Application Support/app.yadlo.wokshop')
DEMO_NAMES = {
    'auto-cut': ('01-stage-wide.mp4', '02-drum-close-up.mp4', '03-keys-close-up.mp4'),
    'test-audio': ('01-glass-waltz-84bpm.wav', '02-circuit-break-152bpm.wav'),
}

START_HERE = """YADLO'S WORKSHOP — TEST KIT

This build runs on Apple silicon Macs. To use Generate AI Cut, you'll need
macOS 26 or later and Apple Intelligence enabled in System Settings.

1. Open Install Yadlos Workshop.pkg and install for your user account.
2. Open Yadlo's Workshop (Test Kit) from your Desktop.
3. In File Library, open Auto-Cut Performance. The three demo videos and
   two extra soundtracks are already included. Use zero for each start.
4. Type an editing direction and click Generate AI Cut. Try "Open on the
   wide shot, cut to drums at 5 seconds, keys at 10, and wide at 20."

This is a private test build. The installer is unsigned and the app is
ad hoc signed. macOS may block a downloaded copy because it has not been
notarized. If that happens, contact the build provider.
"""

DISTRIBUTION = """<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Yadlo's Workshop — Test Kit</title>
  <options customize="never" hostArchitectures="arm64"/>
  <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
  <volume-check>
    <allowed-os-versions><os-version min="12.0"/></allowed-os-versions>
  </volume-check>
  <choices-outline><line choice="workshop"/></choices-outline>
  <choice id="workshop" visible="false">
    <pkg-ref id="app.yadlo.wokshop.test-kit"/>
  </choice>
  <pkg-ref id="app.yadlo.wokshop.test-kit" auth="none">workshop.pkg</pkg-ref>
</installer-gui-script>
"""


def installer(bundle, work, output):
    payload = work / 'payload'
    application = payload / APP_PATH
    application.parent.mkdir(parents=True)
    subprocess.run(['/usr/bin/ditto', str(bundle), str(application)], check=True)
    desktop = payload / 'Desktop'
    desktop.mkdir()
    (desktop / SHORTCUT_NAME).symlink_to(Path('..') / APP_PATH)

    config = payload / MEDIA_PATH
    media = config / 'Workshop Test Media'
    media.mkdir(parents=True)
    names = []
    for folder, files in DEMO_NAMES.items():
        for name in files:
            shutil.copy2(SAMPLES / folder / name, media / name)
            names.append(str(Path(media.name) / name))
    (config / 'workshop-test-media.json').write_text(json.dumps(names, indent=2) + '\n')

    components = work / 'components.plist'
    subprocess.run(['/usr/bin/pkgbuild', '--analyze', '--root', str(payload), str(components)], check=True)
    bundles = plistlib.loads(components.read_bytes())
    for component in bundles:
        component['BundleIsRelocatable'] = False
    components.write_bytes(plistlib.dumps(bundles))
    subprocess.run([
        '/usr/bin/pkgbuild', '--root', str(payload), '--component-plist', str(components), '--ownership', 'preserve',
        '--compression', 'latest', '--min-os-version', '12.0', '--install-location', '/', '--identifier', 'app.yadlo.wokshop.test-kit',
        '--version', '0.2.2', str(work / 'workshop.pkg'),
    ], check=True)
    distribution = work / 'Distribution.xml'
    distribution.write_text(DISTRIBUTION)
    subprocess.run([
        '/usr/bin/productbuild', '--distribution', str(distribution), '--package-path', str(work), str(output),
    ], check=True)


def refresh_test_package(bundle, target=None):
    save_target = target is not None
    if target is None:
        if not CONFIG.exists():
            return None
        target = Path(json.loads(CONFIG.read_text())['directory'])
    else:
        target = target.expanduser().resolve()

    target.mkdir(parents=True, exist_ok=True)
    destination = target / (KIT_NAME + '.zip')
    with TemporaryDirectory(prefix='.workshop-kit-', dir=target) as staging:
        work = Path(staging)
        package = work / INSTALLER_NAME
        installer(bundle, work, package)
        archive = work / destination.name
        with ZipFile(archive, 'w', compression=ZIP_STORED) as zip_file:
            zip_file.write(package, INSTALLER_NAME)
            zip_file.writestr('Start Here.txt', START_HERE)
        with ZipFile(archive) as zip_file:
            if zip_file.testzip():
                raise RuntimeError('The tester archive failed verification.')
        os.replace(archive, destination)

    if save_target:
        CONFIG.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(mode='w', dir=CONFIG.parent, delete=False) as settings:
            json.dump({'directory': str(target)}, settings)
        os.replace(settings.name, CONFIG)
    return destination
