import argparse
import errno
import hashlib
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
from tempfile import TemporaryDirectory

from test_package import refresh_test_package

WORKSHOP = Path(__file__).resolve().parent
SOURCE = WORKSHOP.parent
PROJECT = SOURCE / 'app/src-tauri'
OUTPUT = SOURCE / 'dist-workshop'
APP_NAME = "Yadlo's Workshop.app"
BUNDLE = OUTPUT / APP_NAME


def verify(bundle):
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(bundle)], check=True)


def release_id(bundle):
    contents = bundle / 'Contents'
    props = plistlib.loads((contents / 'Info.plist').read_bytes())
    if props.get('CFBundleIdentifier') != 'app.yadlo.wokshop':
        raise ValueError('The staged app is not Yadlo’s Workshop.')
    digest = hashlib.sha256()
    for file in [
        contents / 'Info.plist',
        contents / 'MacOS' / props['CFBundleExecutable'],
        contents / '_CodeSignature/CodeResources',
    ]:
        with file.open('rb') as handle:
            while chunk := handle.read(1024 * 1024):
                digest.update(chunk)
    return digest.hexdigest()[:24]


def publish(bundle, desktop_releases):
    verify(bundle)
    identifier = release_id(bundle)
    releases = desktop_releases / 'releases'
    releases.mkdir(parents=True, exist_ok=True)
    release = releases / identifier
    installed = release / APP_NAME
    if not installed.exists():
        with TemporaryDirectory(prefix='.staging-', dir=releases) as temporary:
            staged = Path(temporary) / 'release'
            staged.mkdir()
            staged_bundle = staged / APP_NAME
            subprocess.run(['/usr/bin/ditto', str(bundle), str(staged_bundle)], check=True)
            verify(staged_bundle)
            if release_id(staged_bundle) != identifier:
                raise RuntimeError('The app changed during publication.')
            try:
                staged.rename(release)
            except OSError as error:
                if error.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                    raise
    verify(installed)
    if release_id(installed) != identifier:
        raise RuntimeError('The installed release does not match the verified app.')

    current = desktop_releases / APP_NAME
    if current.exists() and not current.is_symlink():
        raise FileExistsError(f'The desktop release pointer already exists as a regular item: {current}')
    with TemporaryDirectory(prefix='.link-', dir=desktop_releases) as temporary:
        pointer = Path(temporary) / 'current'
        pointer.symlink_to(installed.relative_to(desktop_releases), target_is_directory=True)
        os.replace(pointer, current)
    return current


def package():
    exe = BUNDLE / 'Contents/MacOS/YadlosWokshop'
    resources = BUNDLE / 'Contents/Resources'
    exe.parent.mkdir(parents=True, exist_ok=True)
    resources.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SOURCE / 'target/debug/visuals', exe)
    subprocess.run(['/usr/bin/strip', '-S', '-x', str(exe)], check=True)
    tools = resources / 'tools'
    tools.mkdir(exist_ok=True)
    (tools / 'sample-room.wav').unlink(missing_ok=True)
    cache = OUTPUT / 'swift-cache'
    cache.mkdir(exist_ok=True)
    subprocess.run([
        'swiftc', '-O', '-parse-as-library', '-target', 'arm64-apple-macosx12.0',
        '-module-cache-path', str(cache), str(PROJECT / 'tools/WorkshopMerge.swift'),
        '-o', str(tools / 'WorkshopMerge')
    ], check=True)
    for name, filename in {
        'sample-video.mp4': 'sample-video.mp4',
        'sample-black.mp4': 'black-preview.mp4',
        'sample-board.wav': 'board-preview.wav'
    }.items():
        shutil.copy2(WORKSHOP / 'samples' / filename, tools / name)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', str(tools / 'WorkshopMerge')], check=True)
    shutil.copytree(PROJECT / 'presets/starter', resources / 'presets/starter', dirs_exist_ok=True)
    shutil.copytree(WORKSHOP / 'crate-digger', resources / 'crate-digger', dirs_exist_ok=True)
    shutil.copy2(PROJECT / 'icons/icon.icns', resources / 'AppIcon.icns')
    shutil.copy2(SOURCE / 'LICENSE', resources / 'Visual Flow License.txt')
    props = plistlib.loads((PROJECT / 'Info.plist').read_bytes())
    props.update({
        'CFBundleDevelopmentRegion': 'en',
        'CFBundleIdentifier': 'app.yadlo.wokshop',
        'CFBundleExecutable': exe.name,
        'CFBundleName': "Yadlo's Workshop",
        'CFBundleDisplayName': "Yadlo's Workshop",
        'CFBundlePackageType': 'APPL',
        'CFBundleVersion': '3',
        'CFBundleShortVersionString': '0.2.2',
        'CFBundleIconFile': 'AppIcon',
        'LSMinimumSystemVersion': '12.0',
        'NSHighResolutionCapable': True
    })
    (BUNDLE / 'Contents/Info.plist').write_bytes(plistlib.dumps(props))
    subprocess.run([
        '/usr/bin/codesign', '--force', '--sign', '-',
        '--entitlements', str(PROJECT / 'Entitlements.plist'), str(BUNDLE)
    ], check=True)
    subprocess.run(['/usr/bin/plutil', '-lint', str(BUNDLE / 'Contents/Info.plist')], check=True)
    verify(BUNDLE)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description="Package the Apple Silicon desktop app.")
    parser.add_argument('--publish-to', type=Path, help='Atomically update a local shortcut target after packaging.')
    parser.add_argument('--tester-to', type=Path, help='Save a folder to refresh with the tester ZIP after each Workshop package build.')
    args = parser.parse_args()
    package()
    print(publish(BUNDLE,args.publish_to.resolve()) if args.publish_to else BUNDLE)
    tester_zip = refresh_test_package(BUNDLE, args.tester_to)
    if tester_zip:
        print(tester_zip)
